// The ingest pipeline, one queued action per document (components.ts `ingest` queue):
// parse (worker, Docling + scan OCR) → store body, sections, chunks → embed with each active
// model → ready → enrich (LLM card) and semantic links, both best effort.
// A worker that is down or busy defers the document with backoff; a file the worker cannot
// read ends in `error` with an Arabic explanation.
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { enqueueIngest } from "./documents";
import { normalize } from "./lib/arabic";
import { isEmbeddingModel, MODEL_FIELDS, MODELS } from "./lib/env";
import { chatJson, findProvider, LLMError } from "./lib/llm";
import { ENRICH_SYSTEM, enrichUser } from "./lib/prompts";
import type { ParseResult, Settings } from "./lib/types";
import { workerEmbed, WorkerError, workerParse } from "./lib/workerClient";

const MAX_ATTEMPTS = 6;
const CHUNK_BATCH = 200;
const VECTOR_BATCH = 32;

type Job = { doc: Doc<"documents">; text: string | null };

export const job = internalQuery({
  args: { docId: v.id("documents") },
  handler: async (ctx, { docId }): Promise<Job | null> => {
    const doc = await ctx.db.get(docId);
    if (!doc) return null;
    const body = doc.storageId ? null : await ctx.db.query("bodies").withIndex("by_doc", (q) => q.eq("docId", docId)).first();
    return { doc, text: body?.markdown ?? null };
  },
});

export const setStatus = internalMutation({
  args: { docId: v.id("documents"), status: v.union(v.literal("parsing"), v.literal("chunking"), v.literal("embedding")) },
  handler: async (ctx, { docId, status }) => {
    await ctx.db.patch(docId, { status, updatedAt: Date.now() });
  },
});

/** Replace everything a previous run stored, then write body, sections and the first chunk batch. */
export const writeParsed = internalMutation({
  args: { docId: v.id("documents"), parsed: v.any(), chunkCount: v.number() },
  handler: async (ctx, { docId, parsed, chunkCount }) => {
    const p = parsed as Omit<ParseResult, "chunks">;
    for (const table of ["sections", "chunks"] as const) {
      for (const row of await ctx.db.query(table).withIndex("by_doc", (q) => q.eq("docId", docId)).collect()) await ctx.db.delete(row._id);
    }
    const old = await ctx.db.query("bodies").withIndex("by_doc", (q) => q.eq("docId", docId)).first();
    const body = {
      docId,
      markdown: p.markdown ?? "",
      meta: p.meta ?? undefined,
      figures: (p.figures ?? []).map((f) => ({ index: f.index, page: f.page ?? undefined, caption: f.caption ?? undefined })),
      tables: (p.tables ?? []).map((t) => ({ index: t.index, page: t.page ?? undefined, caption: t.caption ?? undefined, chunkOrdinal: t.chunkOrdinal ?? undefined })),
    };
    if (old) await ctx.db.replace(old._id, body);
    else await ctx.db.insert("bodies", body);
    for (const s of p.sections ?? []) {
      await ctx.db.insert("sections", { docId, ordinal: s.ordinal, level: s.level, title: s.title, pageFrom: s.pageFrom ?? undefined, pageTo: s.pageTo ?? undefined });
    }
    const doc = await ctx.db.get(docId);
    const title = doc && (doc.sourceKind === "file" || doc.sourceKind === "folder") && doc.title === doc.filename?.replace(/\.[^.]+$/, "") && p.title ? p.title.slice(0, 300) : undefined;
    await ctx.db.patch(docId, {
      ...(title ? { title } : {}),
      language: p.language ?? undefined,
      arRatio: p.arRatio ?? undefined,
      pageCount: p.pageCount ?? undefined,
      wordCount: p.wordCount ?? undefined,
      chunkCount,
      warnings: p.warnings ?? [],
      updatedAt: Date.now(),
    });
  },
});

export const insertChunks = internalMutation({
  args: { docId: v.id("documents"), chunks: v.any(), sections: v.any() },
  handler: async (ctx, { docId, chunks, sections }) => {
    const secs = sections as { ordinal: number; title: string }[];
    for (const c of chunks as ParseResult["chunks"]) {
      // the section a chunk belongs to: the last section whose title starts its path
      const top = c.sectionPath?.split(" › ").pop()?.trim();
      const sec = top ? [...secs].reverse().find((s) => s.title.trim() === top) : undefined;
      await ctx.db.insert("chunks", {
        docId,
        ordinal: c.ordinal,
        text: c.text,
        norm: normalize(`${c.sectionPath ?? ""} ${c.text}`),
        page: c.page ?? undefined,
        sectionPath: c.sectionPath ?? undefined,
        sectionOrdinal: sec?.ordinal,
        kind: c.kind,
        tokens: c.tokens,
      });
    }
  },
});

export const chunkTexts = internalQuery({
  args: { docId: v.id("documents") },
  handler: async (ctx, { docId }) =>
    (await ctx.db.query("chunks").withIndex("by_doc", (q) => q.eq("docId", docId)).collect()).map((c) => ({ id: c._id, text: c.text, sectionPath: c.sectionPath ?? null, kind: c.kind })),
});

export const setVectors = internalMutation({
  args: { field: v.string(), rows: v.array(v.object({ id: v.id("chunks"), vector: v.array(v.float64()) })) },
  handler: async (ctx, { field, rows }) => {
    for (const r of rows) await ctx.db.patch(r.id, { [field]: r.vector } as Partial<Doc<"chunks">>);
  },
});

export const finish = internalMutation({
  args: { docId: v.id("documents"), embedModels: v.array(v.string()), warnings: v.array(v.string()), summary: v.optional(v.string()) },
  handler: async (ctx, { docId, embedModels, warnings, summary }) => {
    const doc = await ctx.db.get(docId);
    if (!doc) return;
    await ctx.db.patch(docId, {
      status: "ready",
      error: undefined,
      errorKind: undefined,
      embedModels,
      warnings: [...new Set([...doc.warnings, ...warnings])],
      summary: doc.summary ?? summary,
      indexedAt: Date.now(),
      updatedAt: Date.now(),
      attempts: 0,
      nextAttemptAt: undefined,
      enrichStatus: "running",
      linkStatus: "running",
    });
  },
});

export const fail = internalMutation({
  args: { docId: v.id("documents"), message: v.string(), kind: v.string() },
  handler: async (ctx, { docId, message, kind }) => {
    await ctx.db.patch(docId, { status: "error", error: message, errorKind: kind, updatedAt: Date.now() });
  },
});

/** The worker is down or busy: try again later, with backoff, up to MAX_ATTEMPTS. */
export const defer = internalMutation({
  args: { docId: v.id("documents"), reason: v.string() },
  handler: async (ctx, { docId, reason }) => {
    const doc = await ctx.db.get(docId);
    if (!doc) return;
    const attempts = (doc.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await ctx.db.patch(docId, { status: "error", error: `تعذّر الوصول إلى خدمة التحليل بعد ${attempts} محاولات (${reason}). أعد المحاولة بعد تشغيلها.`, errorKind: "worker", attempts, updatedAt: Date.now() });
      return;
    }
    const delayMs = Math.min(60_000 * 2 ** (attempts - 1), 30 * 60_000);
    await ctx.db.patch(docId, { status: "queued", attempts, nextAttemptAt: Date.now() + delayMs, updatedAt: Date.now() });
    await enqueueIngest(ctx, docId, delayMs);
  },
});

export const setCard = internalMutation({
  args: {
    docId: v.id("documents"),
    enrichStatus: v.union(v.literal("done"), v.literal("skipped"), v.literal("error")),
    card: v.optional(v.object({ summary: v.string(), keyPoints: v.array(v.string()), keywords: v.array(v.string()), questions: v.array(v.string()), authors: v.array(v.string()) })),
  },
  handler: async (ctx, { docId, enrichStatus, card }) => {
    await ctx.db.patch(docId, { enrichStatus, ...(card ?? {}) });
  },
});

/* --------------------------------------------------------------- the action */

const ARABIC_ERRORS: Record<string, string> = {
  unsupported_type: "صيغة الملف غير مدعومة.",
  too_large: "الملف أكبر من الحد الذي تقبله خدمة التحليل.",
  parse_failed: "تعذّر تحليل الملف.",
  invalid_request: "رفضت خدمة التحليل الملف.",
  unauthorized: "رمز خدمة التحليل (WORKER_TOKEN) لا يطابق إعداد الخادم.",
};

export const process = internalAction({
  args: { docId: v.id("documents") },
  handler: async (ctx, { docId }) => {
    const j = await ctx.runQuery(internal.ingest.job, { docId });
    if (!j || j.doc.deletedAt || j.doc.status === "ready") return;
    const { doc } = j;
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});

    // 1. parse
    await ctx.runMutation(internal.ingest.setStatus, { docId, status: "parsing" });
    let parsed: ParseResult;
    try {
      const file = await fileOf(ctx, j);
      parsed = await workerParse(file, { ocr: "auto", langHint: null }, { maxMs: 40 * 60_000 });
    } catch (e) {
      return await failOrDefer(ctx, docId, e);
    }
    if (!parsed.chunks?.length) {
      const scan = parsed.warnings?.some((w) => w.startsWith("ocr_"));
      await ctx.runMutation(internal.ingest.fail, { docId, kind: "empty", message: scan ? "لم يُستخرج نص من الملف بعد التعرف الضوئي. تحقق من جودة المسح." : "لم يُستخرج من الملف أي نص." });
      return;
    }

    // 2. store
    await ctx.runMutation(internal.ingest.setStatus, { docId, status: "chunking" });
    const { chunks, ...rest } = parsed;
    await ctx.runMutation(internal.ingest.writeParsed, { docId, parsed: rest, chunkCount: chunks.length });
    for (let i = 0; i < chunks.length; i += CHUNK_BATCH) {
      await ctx.runMutation(internal.ingest.insertChunks, { docId, chunks: chunks.slice(i, i + CHUNK_BATCH), sections: parsed.sections ?? [] });
    }

    // 3. embed
    await ctx.runMutation(internal.ingest.setStatus, { docId, status: "embedding" });
    const rows = await ctx.runQuery(internal.ingest.chunkTexts, { docId });
    const done: string[] = [];
    const warnings: string[] = [];
    for (const model of settings.activeEmbedModels.filter(isEmbeddingModel)) {
      try {
        const texts = rows.map((r) => (r.sectionPath ? `${r.sectionPath}\n${r.text}` : r.text));
        const { vectors } = await workerEmbed(model, texts, "document", MODELS[model], { timeoutMs: 15 * 60_000 });
        const field = MODEL_FIELDS[model].field;
        for (let i = 0; i < rows.length; i += VECTOR_BATCH) {
          await ctx.runMutation(internal.ingest.setVectors, { field, rows: rows.slice(i, i + VECTOR_BATCH).map((r, k) => ({ id: r.id, vector: vectors[i + k]! })) });
        }
        done.push(model);
      } catch (e) {
        if (e instanceof WorkerError && e.retryable) return await failOrDefer(ctx, docId, e);
        warnings.push(`model_unavailable:${model}`);
      }
    }
    if (!done.length && settings.activeEmbedModels.length) warnings.push("bm25_only");

    // 4. ready
    const firstText = rows.find((r) => r.kind === "text")?.text ?? rows[0]?.text ?? "";
    await ctx.runMutation(internal.ingest.finish, { docId, embedModels: done, warnings, summary: firstText.replace(/\s+/g, " ").slice(0, 220) || undefined });

    // 5. card and links: never fail the document
    await enrich(ctx, doc, rows.map((r) => r.text), settings).catch(() => ctx.runMutation(internal.ingest.setCard, { docId, enrichStatus: "error" }));
    await ctx.runAction(internal.links.computeSemantic, { docId }).catch(() => ctx.runMutation(internal.links.setLinkStatus, { docId, linkStatus: "error" }));
  },
});

async function fileOf(ctx: ActionCtx, j: Job): Promise<{ bytes: Uint8Array; filename: string; contentType: string }> {
  if (j.doc.storageId) {
    const blob = await ctx.storage.get(j.doc.storageId);
    if (!blob) throw new WorkerError("invalid_request", "الملف الأصلي غير موجود في التخزين.");
    return { bytes: new Uint8Array(await blob.arrayBuffer()), filename: j.doc.filename ?? `file.${j.doc.kind}`, contentType: blob.type || j.doc.mimeType || "application/octet-stream" };
  }
  return { bytes: new TextEncoder().encode(j.text ?? ""), filename: "note.md", contentType: "text/markdown" };
}

async function failOrDefer(ctx: ActionCtx, docId: Id<"documents">, e: unknown): Promise<void> {
  if (e instanceof WorkerError && e.retryable) {
    await ctx.runMutation(internal.ingest.defer, { docId, reason: e.message });
    return;
  }
  const code = e instanceof WorkerError ? e.code : "internal";
  const detail = e instanceof Error ? e.message : String(e);
  const message = ARABIC_ERRORS[code] ? `${ARABIC_ERRORS[code]} (${detail})` : `تعذّرت معالجة المستند: ${detail}`;
  await ctx.runMutation(internal.ingest.fail, { docId, kind: code, message: message.slice(0, 500) });
}

type Card = { summary?: unknown; keyPoints?: unknown; keywords?: unknown; questions?: unknown; authors?: unknown };
const strings = (x: unknown, max: number) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => s.trim()).slice(0, max) : []);

async function enrich(ctx: ActionCtx, doc: Doc<"documents">, texts: string[], settings: Settings): Promise<void> {
  const provider = findProvider(settings.llmProviders, settings.llmModel) ?? settings.llmProviders.find((p) => p.id === settings.llmProviderId);
  if (!provider) {
    await ctx.runMutation(internal.ingest.setCard, { docId: doc._id, enrichStatus: "skipped" });
    return;
  }
  let excerpt = "";
  for (const t of texts) {
    if (excerpt.length + t.length > 7000) break;
    excerpt += `${t}\n\n`;
  }
  try {
    const { value } = await chatJson<Card>(provider, {
      model: settings.llmModel,
      messages: [{ role: "system", content: ENRICH_SYSTEM }, { role: "user", content: enrichUser(doc.title, excerpt || texts[0]?.slice(0, 7000) || "") }],
      maxTokens: 2048,
      temperature: 0.2,
      timeoutMs: 240_000,
    });
    const card = {
      summary: typeof value.summary === "string" ? value.summary.trim().slice(0, 600) : "",
      keyPoints: strings(value.keyPoints, 6),
      keywords: strings(value.keywords, 10),
      questions: strings(value.questions, 5),
      authors: strings(value.authors, 8),
    };
    await ctx.runMutation(internal.ingest.setCard, { docId: doc._id, enrichStatus: card.summary ? "done" : "error", card: card.summary ? card : undefined });
  } catch (e) {
    await ctx.runMutation(internal.ingest.setCard, { docId: doc._id, enrichStatus: e instanceof LLMError && (e.code === "unreachable" || e.code === "no_key") ? "skipped" : "error" });
  }
}
