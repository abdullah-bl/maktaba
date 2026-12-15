// Links between documents (AGENT_LAYER §3): manual ones the user makes, semantic ones computed
// after ingest. Semantic: up to 12 chunks of the document, each searched in the first active
// embedding model's index; another document's score is the mean of its best 3 chunk matches
// (cosine), kept above `linksMinSemantic`, top 8. `why` names the best matching section pair.
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation } from "./_generated/server";
import { requireUser, visibleDoc } from "./lib/access";
import { isEmbeddingModel, MODEL_FIELDS } from "./lib/env";
import { badRequest, forbidden, notFound, type Settings } from "./lib/types";

const SAMPLE = 12;
const KEEP = 8;

export const create = mutation({
  args: { docIdA: v.id("documents"), docIdB: v.id("documents"), note: v.optional(v.string()) },
  handler: async (ctx, { docIdA, docIdB, note }) => {
    const user = await requireUser(ctx);
    if (docIdA === docIdB) badRequest("لا يمكن ربط المستند بنفسه.");
    const a = await visibleDoc(ctx, user, docIdA);
    const b = await visibleDoc(ctx, user, docIdB);
    const existing = await ctx.db.query("links").withIndex("by_pair", (q) => q.eq("fromId", a._id).eq("toId", b._id).eq("kind", "manual")).first();
    if (existing) return { id: existing._id };
    const id = await ctx.db.insert("links", {
      fromId: a._id, toId: b._id, kind: "manual", score: 1,
      why: note?.trim() || `ربطه ${user.name ?? "مستخدم"} يدويًا.`, note: note?.trim() || undefined, createdById: user._id, createdAt: Date.now(),
    });
    return { id };
  },
});

export const remove = mutation({
  args: { id: v.id("links") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const l = await ctx.db.get(id);
    if (!l) notFound("الرابط غير موجود.");
    await visibleDoc(ctx, user, l.fromId);
    await visibleDoc(ctx, user, l.toId);
    if (l.kind === "manual" && l.createdById !== user._id && user.role !== "owner") forbidden();
    await ctx.db.delete(id);
  },
});

export const setLinkStatus = internalMutation({
  args: { docId: v.id("documents"), linkStatus: v.union(v.literal("done"), v.literal("error"), v.literal("running")) },
  handler: async (ctx, { docId, linkStatus }) => {
    await ctx.db.patch(docId, { linkStatus });
  },
});

/** The document's first chunks that have a vector for `field`, with those vectors. */
export const sample = internalQuery({
  args: { docId: v.id("documents"), field: v.string() },
  handler: async (ctx, { docId, field }) => {
    const out: { id: Id<"chunks">; sectionPath: string | null; vector: number[] }[] = [];
    for (const c of await ctx.db.query("chunks").withIndex("by_doc", (q) => q.eq("docId", docId)).collect()) {
      const vec = (c as Record<string, unknown>)[field];
      if (c.kind === "heading" || !Array.isArray(vec)) continue;
      out.push({ id: c._id, sectionPath: c.sectionPath ?? null, vector: vec as number[] });
    }
    if (out.length <= SAMPLE) return out;
    const step = out.length / SAMPLE; // spread over the whole document, not just its start
    return Array.from({ length: SAMPLE }, (_, i) => out[Math.floor(i * step)]!);
  },
});

export const chunkInfo = internalQuery({
  args: { ids: v.array(v.id("chunks")) },
  handler: async (ctx, { ids }) => {
    const out: Record<string, { docId: Id<"documents">; sectionPath: string | null }> = {};
    for (const id of ids) {
      const c = await ctx.db.get(id);
      if (c) out[id] = { docId: c.docId, sectionPath: c.sectionPath ?? null };
    }
    return out;
  },
});

export const replaceSemantic = internalMutation({
  args: { docId: v.id("documents"), links: v.array(v.object({ toId: v.id("documents"), score: v.number(), why: v.string() })) },
  handler: async (ctx, { docId, links }) => {
    for (const l of await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", docId)).collect()) {
      if (l.kind === "semantic") await ctx.db.delete(l._id);
    }
    for (const l of links) {
      const other = await ctx.db.get(l.toId);
      if (!other || other.deletedAt) continue;
      // one semantic edge per pair: keep the stronger direction
      const reverse = await ctx.db.query("links").withIndex("by_pair", (q) => q.eq("fromId", l.toId).eq("toId", docId).eq("kind", "semantic")).first();
      if (reverse) {
        if (reverse.score < l.score) await ctx.db.patch(reverse._id, { score: l.score, why: l.why });
        continue;
      }
      await ctx.db.insert("links", { fromId: docId, toId: l.toId, kind: "semantic", score: l.score, why: l.why, createdAt: Date.now() });
    }
    await ctx.db.patch(docId, { linkStatus: "done" });
  },
});

export const computeSemantic = internalAction({
  args: { docId: v.id("documents") },
  handler: async (ctx, { docId }): Promise<void> => {
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    const model = settings.activeEmbedModels.find(isEmbeddingModel);
    if (!model) {
      await ctx.runMutation(internal.links.setLinkStatus, { docId, linkStatus: "done" });
      return;
    }
    const { field, index } = MODEL_FIELDS[model];
    const mine = await ctx.runQuery(internal.links.sample, { docId, field });
    const perDoc = new Map<string, { scores: number[]; best: number; why: [string | null, string | null] }>();
    const hitIds = new Set<Id<"chunks">>();
    const found: { from: string | null; hits: { _id: Id<"chunks">; _score: number }[] }[] = [];
    for (const c of mine) {
      const hits = (await ctx.vectorSearch("chunks", index as never, { vector: c.vector, limit: 24 })) as { _id: Id<"chunks">; _score: number }[];
      hits.forEach((h) => hitIds.add(h._id));
      found.push({ from: c.sectionPath, hits });
    }
    const info: Record<string, { docId: Id<"documents">; sectionPath: string | null }> = await ctx.runQuery(internal.links.chunkInfo, { ids: [...hitIds] });
    for (const { from, hits } of found) {
      const bestPerDoc = new Map<string, { score: number; section: string | null }>();
      for (const h of hits) {
        const i = info[h._id];
        if (!i || i.docId === docId) continue;
        const cur = bestPerDoc.get(i.docId);
        if (!cur || h._score > cur.score) bestPerDoc.set(i.docId, { score: h._score, section: i.sectionPath });
      }
      for (const [other, b] of bestPerDoc) {
        const acc = perDoc.get(other) ?? { scores: [], best: -1, why: [null, null] };
        acc.scores.push(b.score);
        if (b.score > acc.best) acc.best = b.score, acc.why = [from, b.section];
        perDoc.set(other, acc);
      }
    }
    const ranked = [...perDoc.entries()]
      .map(([other, a]) => {
        const top = a.scores.sort((x, y) => y - x).slice(0, 3);
        return { toId: other as Id<"documents">, score: Math.round((top.reduce((s, x) => s + x, 0) / top.length) * 1000) / 1000, why: whyText(a.why) };
      })
      .filter((l) => l.score >= settings.linksMinSemantic)
      .sort((x, y) => y.score - x.score)
      .slice(0, KEEP);
    await ctx.runMutation(internal.links.replaceSemantic, { docId, links: ranked });
  },
});

function whyText([a, b]: [string | null, string | null]): string {
  const last = (p: string | null) => p?.split(" › ").pop()?.trim() || null;
  const x = last(a);
  const y = last(b);
  if (x && y) return `يتقارب «${x}» مع «${y}».`;
  if (x || y) return `يتقارب المحتوى حول «${x ?? y}».`;
  return "يتقارب المحتوى في الموضوع العام.";
}

/** Links of a document the user may see, both directions (graph, agent, MCP). */
export const ofDoc = internalQuery({
  args: { docId: v.id("documents") },
  handler: async (ctx, { docId }): Promise<Doc<"links">[]> => {
    const from = await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", docId)).collect();
    const to = await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", docId)).collect();
    return [...from, ...to];
  },
});
