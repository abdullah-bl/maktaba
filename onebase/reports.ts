// Reports (AGENT_LAYER §4): plan → search → read → write → finalize, as one queued action.
// `stage` is a key the UI maps to its steps (plan, search, read, write, finalize, done);
// `stageDetail` is the Arabic line it shows. Export is a query returning the file's text:
// onebase keeps every /api/* path for itself, so a custom HTTP route can't serve it.
import { onCompleteArgs } from "onebase/components/work-queue";
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { own, requireUser, unauthenticated } from "./lib/access";
import { RefRegistry } from "./lib/agentTools";
import { chat, chatJson, findProvider, LLMError, PLAN_TOKENS, REPORT_SECTION_TOKENS, TIMEOUT } from "./lib/llm";
import { REPORT_PLAN_SYSTEM, REPORT_SECTION_SYSTEM, REPORT_SUMMARY_SYSTEM, reportPlanUser, reportSectionUser } from "./lib/prompts";
import { stripRefs } from "./lib/refs";
import { badRequest, notFound, type Settings } from "./lib/types";
import { hybridSearch, type Scope } from "./search";

const MAX_SOURCES = 60;
const READ_TOP = 25;

export function reportView(r: Doc<"reports">) {
  const outline = (r.outline ?? []) as { heading: string }[];
  return {
    id: r._id,
    title: r.title,
    topic: r.topic,
    scope: r.scope ?? null,
    status: r.status,
    stage: r.stage ?? null,
    stageDetail: r.stageDetail ?? null,
    outline: outline.map((o) => ({ heading: o.heading })),
    sectionsProgress: typeof r.sectionsProgress === "number" ? r.sectionsProgress : 0,
    contentMd: r.contentMd ?? null,
    sources: r.sources ?? [],
    related: r.related ?? [],
    wordCount: r.wordCount ?? null,
    model: r.model ?? null,
    error: r.error ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export const list = query({
  args: { limit: v.optional(v.number()), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const rows = await ctx.db.query("reports").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").collect();
    const start = a.cursor ? Number(a.cursor) || 0 : 0;
    const limit = Math.min(Math.max(a.limit ?? 30, 1), 100);
    return { items: rows.slice(start, start + limit).map(reportView), nextCursor: start + limit < rows.length ? String(start + limit) : null };
  },
});

export const get = query({
  args: { id: v.id("reports") },
  handler: async (ctx, { id }) => reportView(own(await ctx.db.get(id), await requireUser(ctx), "التقرير")),
});

export const getAs = internalQuery({
  args: { userId: v.id("users"), id: v.id("reports") },
  handler: async (ctx, { userId, id }) => {
    const r = await ctx.db.get(id);
    if (!r || r.ownerId !== userId) notFound("التقرير غير موجود.");
    return reportView(r);
  },
});

const createArgs = {
  topic: v.string(),
  collectionId: v.optional(v.union(v.id("collections"), v.null())),
  docIds: v.optional(v.array(v.id("documents"))),
  title: v.optional(v.string()),
  model: v.optional(v.string()),
};

export const create = action({
  args: createArgs,
  handler: async (ctx, a): Promise<{ id: Id<"reports"> }> => {
    const userId = (await getAuthUserId(ctx)) as Id<"users"> | null;
    if (!userId) unauthenticated();
    return createAs(ctx, userId, a);
  },
});

export async function createAs(
  ctx: Pick<ActionCtx, "runMutation">,
  userId: Id<"users">,
  a: { topic: string; collectionId?: Id<"collections"> | null; docIds?: Id<"documents">[]; title?: string; model?: string },
): Promise<{ id: Id<"reports"> }> {
  if (!a.topic.trim()) badRequest("اكتب موضوع التقرير.");
  if (a.topic.length > 1000) badRequest("الموضوع أطول من 1000 حرف.");
  return ctx.runMutation(internal.reports.start, { userId, ...a, topic: a.topic.trim() });
}

export const start = internalMutation({
  args: { userId: v.id("users"), ...createArgs },
  handler: async (ctx, a) => {
    let label = "المكتبة كلها";
    if (a.docIds?.length) label = `${a.docIds.length} مستندات مختارة`;
    else if (a.collectionId) {
      const c = await ctx.db.get(a.collectionId);
      if (!c) notFound("المجموعة غير موجودة.");
      label = `مجموعة «${c.name}»`;
    }
    const now = Date.now();
    const id = await ctx.db.insert("reports", {
      ownerId: a.userId,
      title: a.title?.trim() || a.topic.slice(0, 120),
      topic: a.topic,
      scope: { collectionId: a.collectionId ?? null, docIds: a.docIds ?? null, label },
      status: "queued",
      stage: "queued",
      stageDetail: "في الانتظار",
      outline: [],
      sectionsProgress: 0,
      sources: [],
      related: [],
      model: a.model,
      createdAt: now,
      updatedAt: now,
    });
    const item = await ctx.components.reports.enqueueAction({ fn: internal.reports.generate, args: { id }, onComplete: internal.reports.settled, context: { id } });
    await ctx.db.patch(id, { queueItemId: String(item) });
    return { id };
  },
});

export const cancel = mutation({
  args: { id: v.id("reports") },
  handler: async (ctx, { id }) => {
    const r = own(await ctx.db.get(id), await requireUser(ctx), "التقرير");
    if (r.status !== "queued" && r.status !== "running") return;
    await ctx.db.patch(id, { cancelRequested: true, status: "cancelled", stageDetail: "أُلغي", updatedAt: Date.now() });
    if (r.queueItemId) await ctx.components.reports.cancel({ id: r.queueItemId }).catch(() => undefined);
  },
});

export const remove = mutation({
  args: { id: v.id("reports") },
  handler: async (ctx, { id }) => {
    const r = own(await ctx.db.get(id), await requireUser(ctx), "التقرير");
    if (r.queueItemId && (r.status === "queued" || r.status === "running")) await ctx.components.reports.cancel({ id: r.queueItemId }).catch(() => undefined);
    await ctx.db.delete(id);
  },
});

/** The report as a file: `{ filename, mime, content }`; the web saves it as a download. */
export const exportFile = query({
  args: { id: v.id("reports"), format: v.union(v.literal("md"), v.literal("html")) },
  handler: async (ctx, { id, format }) => {
    const r = own(await ctx.db.get(id), await requireUser(ctx), "التقرير");
    if (r.status !== "ready" || !r.contentMd) badRequest("التقرير لم يكتمل بعد.");
    const safe = r.title.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 120) || "تقرير";
    return format === "md"
      ? { filename: `${safe}.md`, mime: "text/markdown; charset=utf-8", content: r.contentMd }
      : { filename: `${safe}.html`, mime: "text/html; charset=utf-8", content: toHtml(r.title, r.contentMd) };
  },
});

/* ------------------------------------------------------------- generation */

export const settled = internalMutation({
  args: onCompleteArgs(v.object({ id: v.id("reports") })),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "failed") console.error(`report run failed: ${result.error}`);
    const r = await ctx.db.get(context.id);
    if (r && (r.status === "running" || r.status === "queued") && result.kind !== "success") {
      await ctx.db.patch(r._id, { status: result.kind === "canceled" ? "cancelled" : "error", error: result.kind === "failed" ? "توقف التقرير بسبب خطأ غير متوقع." : undefined, updatedAt: Date.now() });
    }
  },
});

export const load = internalQuery({
  args: { id: v.id("reports") },
  handler: async (ctx, { id }) => {
    const r = await ctx.db.get(id);
    if (!r) return null;
    const titles: string[] = [];
    const scope = (r.scope ?? {}) as { collectionId: Id<"collections"> | null; docIds: Id<"documents">[] | null; label: string };
    if (scope.docIds?.length) for (const d of scope.docIds) titles.push((await ctx.db.get(d))?.title ?? "");
    else {
      const docs = scope.collectionId
        ? await ctx.db.query("documents").withIndex("by_collection", (q) => q.eq("collectionId", scope.collectionId!)).collect()
        : await ctx.db.query("documents").withIndex("by_createdAt").order("desc").take(80);
      for (const d of docs) if (!d.deletedAt && d.status === "ready" && (d.visibility === "shared" || d.ownerId === r.ownerId)) titles.push(d.title);
    }
    return { report: r, scope, titles: titles.filter(Boolean) };
  },
});

/** Progress write that loses to a cancel: returns false once the report stopped running. */
export const progress = internalMutation({
  args: { id: v.id("reports"), patch: v.any() },
  handler: async (ctx, { id, patch }) => {
    const r = await ctx.db.get(id);
    if (!r || r.cancelRequested || (r.status !== "running" && r.status !== "queued")) return false;
    // null clears a field: undefined keys would be lost on the way here from the action
    const clean = Object.fromEntries(Object.entries(patch as object).map(([k, x]) => [k, x === null ? undefined : x]));
    await ctx.db.patch(id, { ...clean, updatedAt: Date.now() });
    return true;
  },
});

/** Neighbouring chunks of a source, for context while writing. */
export const around = internalQuery({
  args: { docId: v.id("documents"), ordinal: v.number() },
  handler: async (ctx, { docId, ordinal }) => {
    const rows = await ctx.db.query("chunks").withIndex("by_doc", (q) => q.eq("docId", docId).gte("ordinal", ordinal - 1).lte("ordinal", ordinal + 1)).collect();
    return rows.map((c) => ({ ordinal: c.ordinal, text: c.text }));
  },
});

export const relatedDocs = internalQuery({
  args: { userId: v.id("users"), docIds: v.array(v.id("documents")) },
  handler: async (ctx, { userId, docIds }) => {
    const used = new Set<string>(docIds);
    const score = new Map<string, number>();
    for (const id of docIds) {
      const from = await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", id)).collect();
      const to = await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", id)).collect();
      for (const l of [...from, ...to]) {
        const other = l.fromId === id ? l.toId : l.fromId;
        if (!used.has(other)) score.set(other, (score.get(other) ?? 0) + l.score);
      }
    }
    const out = [];
    for (const [id, _s] of [...score].sort((a, b) => b[1] - a[1])) {
      const d = await ctx.db.get(id as Id<"documents">);
      if (d && !d.deletedAt && (d.visibility === "shared" || d.ownerId === userId)) out.push({ docId: d._id, title: d.title });
      if (out.length === 5) break;
    }
    return out;
  },
});

type Plan = { title?: unknown; outline?: { heading?: unknown; searchQueries?: unknown }[] };

export const generate = internalAction({
  args: { id: v.id("reports") },
  handler: async (ctx, { id }): Promise<void> => {
    const loaded = await ctx.runQuery(internal.reports.load, { id });
    if (!loaded || loaded.report.status !== "queued") return;
    const { report: r, scope: sc, titles } = loaded;
    const userId = r.ownerId;
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    const model = r.model || settings.llmModel;
    const provider = findProvider(settings.llmProviders, model);
    const step = (patch: Record<string, unknown>) => ctx.runMutation(internal.reports.progress, { id, patch });
    const fail = (error: string) => ctx.runMutation(internal.reports.progress, { id, patch: { status: "error", error, stageDetail: null } });
    if (!provider) return void (await fail("لم يُضبط نموذج لغوي. أضف مزوّدًا ونموذجًا من الإعدادات."));
    const scope: Scope = { collectionId: sc.collectionId, docIds: sc.docIds };

    try {
      // 1. plan
      if (!(await step({ status: "running", model, stage: "plan", stageDetail: "أخطط أقسام التقرير" }))) return;
      const { value: plan } = await chatJson<Plan>(provider, {
        model,
        messages: [{ role: "system", content: REPORT_PLAN_SYSTEM }, { role: "user", content: reportPlanUser(r.topic, sc.label, titles) }],
        maxTokens: PLAN_TOKENS,
        temperature: 0.3,
        timeoutMs: TIMEOUT.first,
      });
      const outline = (plan.outline ?? [])
        .map((o) => ({
          heading: typeof o.heading === "string" ? o.heading.trim() : "",
          queries: Array.isArray(o.searchQueries) ? o.searchQueries.filter((q): q is string => typeof q === "string" && !!q.trim()).slice(0, 4) : [],
        }))
        .filter((o) => o.heading)
        .slice(0, 6);
      if (!outline.length) outline.push({ heading: r.topic.slice(0, 80), queries: [r.topic] });
      for (const o of outline) if (!o.queries.length) o.queries.push(o.heading);
      const title = r.title === r.topic.slice(0, 120) && typeof plan.title === "string" && plan.title.trim() ? plan.title.trim().slice(0, 160) : r.title;
      if (!(await step({ title, outline: outline.map((o) => ({ heading: o.heading })) }))) return;

      // 2. search
      const registry = new RefRegistry();
      const meta = new Map<string, { docId: Id<"documents">; ordinal: number; score: number; collectionName: string | null }>();
      const perSection: string[][] = outline.map(() => []);
      const passes = [...outline.map((o, i) => ({ i, q: o.queries })), { i: -1, q: [r.topic] }];
      for (const p of passes) {
        for (const q of p.q) {
          if (!(await step({ stage: "search", stageDetail: `أبحث عن: ${q}` }))) return;
          const res = await hybridSearch(ctx, userId, q, { ...scope, limit: 10, settings });
          for (const h of res.hits) {
            if (!meta.has(h.chunkId) && meta.size >= MAX_SOURCES) continue;
            const ref = registry.add(h);
            const m = meta.get(h.chunkId);
            if (!m || m.score < h.score) meta.set(h.chunkId, { docId: h.docId, ordinal: h.ordinal, score: h.score, collectionName: h.collectionName });
            if (p.i >= 0 && !perSection[p.i]!.includes(ref)) perSection[p.i]!.push(ref);
          }
        }
      }
      if (!registry.refs.length) {
        return void (await fail("لم أجد في النطاق المختار مقاطع تتصل بهذا الموضوع. جرّب صياغة أخرى أو نطاقًا أوسع."));
      }

      // 3. read: neighbouring chunks of the strongest sources
      if (!(await step({ stage: "read", stageDetail: "أقرأ السياق حول أقوى المصادر" }))) return;
      const context = new Map<string, string>();
      const strongest = registry.refs.map((ref) => ({ ref, m: meta.get(ref.chunkId)! })).sort((a, b) => b.m.score - a.m.score).slice(0, READ_TOP);
      for (const { ref, m } of strongest) {
        const rows = await ctx.runQuery(internal.reports.around, { docId: m.docId, ordinal: m.ordinal });
        context.set(ref.ref, rows.map((x) => x.text).join("\n"));
      }
      const passage = (ref: string) => {
        const x = registry.refs.find((y) => y.ref === ref)!;
        return `[${ref}] «${x.title}»${x.page ? ` ص ${x.page}` : ""}${x.sectionPath ? ` · ${x.sectionPath}` : ""}\n${(context.get(ref) ?? x.snippet).slice(0, 2400)}`;
      };

      // 4. write each section
      const sections: string[] = [];
      for (let i = 0; i < outline.length; i++) {
        const o = outline[i]!;
        if (!(await step({ stage: "write", stageDetail: `أكتب قسم «${o.heading}»`, sectionsProgress: i }))) return;
        const refs = perSection[i]!.length ? perSection[i]! : registry.refs.slice(0, 8).map((x) => x.ref);
        const res = await chat(provider, {
          model,
          messages: [{ role: "system", content: REPORT_SECTION_SYSTEM }, { role: "user", content: reportSectionUser(r.topic, o.heading, refs.slice(0, 14).map(passage).join("\n\n")) }],
          maxTokens: REPORT_SECTION_TOKENS,
          temperature: 0.3,
          timeoutMs: TIMEOUT.report,
        });
        sections.push(`## ${o.heading}\n\n${registry.validate(res.content.trim()).text}`);
      }

      // 5. finalize
      if (!(await step({ stage: "finalize", stageDetail: "أكتب الخلاصة وأجهّز المصادر", sectionsProgress: outline.length }))) return;
      const body = sections.join("\n\n");
      let summary = "";
      let gaps: string[] = [];
      try {
        const res = await chat(provider, { model, messages: [{ role: "system", content: REPORT_SUMMARY_SYSTEM }, { role: "user", content: body.slice(0, 24_000) }], maxTokens: 2048, temperature: 0.3, timeoutMs: TIMEOUT.report });
        const [s, g = ""] = res.content.split(/^\s*---\s*$/m);
        summary = registry.validate((s ?? "").trim()).text;
        gaps = g.split("\n").map((l) => l.replace(/^\s*[-*•]\s*/, "").trim()).filter(Boolean).slice(0, 5);
      } catch {
        /* a report without a summary is still a report */
      }
      const { citations } = registry.validate(`${summary}\n${body}`);
      // renumber the cited sources R1..Rn in order of first use
      const renum = new Map(citations.map((c, i) => [c.ref, `R${i + 1}`]));
      const swap = (t: string) => t.replace(/\[R(\d+)\]/g, (_m, n: string) => `[${renum.get(`R${n}`) ?? `R${n}`}]`);
      const sources = citations.map((c) => ({ ...c, ref: renum.get(c.ref)! }));
      const date = new Intl.DateTimeFormat("ar", { dateStyle: "long" }).format(new Date());
      const md = [
        `# ${title}`,
        `> النطاق: ${sc.label} · ${date}`,
        summary ? `## الخلاصة التنفيذية\n\n${swap(summary)}` : "",
        swap(body),
        `## المصادر\n\n${sources.map((s, i) => `${i + 1}. [${s.ref}] ${s.title}${s.page ? ` — ص ${s.page}` : ""}${meta.get(s.chunkId)?.collectionName ? ` · ${meta.get(s.chunkId)!.collectionName}` : ""}`).join("\n")}`,
        gaps.length ? `## ثغرات وأسئلة مقترحة\n\n${gaps.map((g) => `- ${g}`).join("\n")}` : "",
      ].filter(Boolean).join("\n\n");
      const related = await ctx.runQuery(internal.reports.relatedDocs, { userId, docIds: [...new Set(sources.map((s) => s.docId as Id<"documents">))] });
      await step({
        status: "ready",
        stage: "done",
        stageDetail: null,
        contentMd: md,
        sources,
        related,
        wordCount: stripRefs(md).split(/\s+/).filter(Boolean).length,
        sectionsProgress: outline.length,
      });
    } catch (e) {
      const msg =
        e instanceof LLMError
          ? e.code === "timeout"
            ? "انتهت مهلة النموذج اللغوي أثناء كتابة التقرير."
            : e.code === "unreachable"
              ? "تعذّر الوصول إلى خادم النموذج اللغوي."
              : `تعذّرت كتابة التقرير: ${e.message}`
          : `تعذّرت كتابة التقرير: ${e instanceof Error ? e.message : String(e)}`;
      await fail(msg);
    }
  },
});

/* ------------------------------------------------------------------ export */

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function inline(s: string): string {
  return esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\[R(\d+)\]/g, '<sup class="ref">[R$1]</sup>');
}

/** Small Markdown → HTML for the export (headings, quotes, lists, paragraphs). */
export function toHtml(title: string, md: string): string {
  const out: string[] = [];
  for (const block of md.split(/\n{2,}/)) {
    const b = block.trim();
    if (!b) continue;
    const h = b.match(/^(#{1,4})\s+(.*)$/);
    if (h) out.push(`<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`);
    else if (b.startsWith(">")) out.push(`<blockquote>${inline(b.replace(/^>\s?/gm, ""))}</blockquote>`);
    else if (/^(\d+\.|[-*])\s/.test(b)) {
      const tag = /^\d+\./.test(b) ? "ol" : "ul";
      out.push(`<${tag}>${b.split("\n").map((l) => `<li>${inline(l.replace(/^(\d+\.|[-*])\s+/, ""))}</li>`).join("")}</${tag}>`);
    } else out.push(`<p>${inline(b).replace(/\n/g, "<br>")}</p>`);
  }
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:"Amiri","Noto Naskh Arabic",serif;max-width:46rem;margin:3rem auto;padding:0 1rem;line-height:1.9;color:#222}h1{line-height:1.4}blockquote{color:#666;margin:0;border-inline-start:3px solid #ccc;padding-inline-start:1rem}.ref{color:#8a5a00;font-size:.75em}</style>
</head><body>
${out.join("\n")}
</body></html>
`;
}
