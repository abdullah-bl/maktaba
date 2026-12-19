// Classification (CONTRACT §1 Classification, §3 Labels). Embedding-based: each label's
// "name + description" is embedded; a record whose centroid is within the threshold of a label
// gets a `suggested` row. User decisions (accepted / rejected / assigned) are never overwritten.
// The local LLM is used only by suggestTaxonomy, and is optional.
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { normalize } from "./lib/arabic";
import { cosine, meanVector } from "./lib/db";
import { envProviders, isEmbeddingModel, MODEL_FIELDS, MODELS } from "./lib/env";
import { chatJson, findProvider, LLMError } from "./lib/llm";
import { badRequest, notFound, type Settings, unavailable } from "./lib/types";
import { workerEmbed } from "./lib/workerClient";

const labelText = (l: { name: string; description: string | null }) => (l.description ? `${l.name}: ${l.description}` : l.name);

export const list = query({
  args: {},
  handler: async (ctx) => {
    const out = [];
    for (const l of await ctx.db.query("labels").collect()) {
      const accepted = await ctx.db.query("recordLabels").withIndex("by_label", (q) => q.eq("labelId", l._id).eq("status", "accepted")).collect();
      const suggested = await ctx.db.query("recordLabels").withIndex("by_label", (q) => q.eq("labelId", l._id).eq("status", "suggested")).collect();
      out.push({ id: l._id, name: l.name, parentId: l.parentId, description: l.description, origin: l.origin, acceptedCount: accepted.length, suggestedCount: suggested.length });
    }
    return out.sort((a, b) => b.acceptedCount + b.suggestedCount - (a.acceptedCount + a.suggestedCount) || a.name.localeCompare(b.name, "ar"));
  },
});

async function checkName(ctx: { db: any }, name: string, except?: Id<"labels">): Promise<string> {
  const n = name.trim();
  if (!n) badRequest("اكتب اسماً للتصنيف.");
  if (n.length > 120) badRequest("اسم التصنيف طويل جداً.");
  const same = (await ctx.db.query("labels").withIndex("by_normName", (q: any) => q.eq("normName", normalize(n))).first()) as Doc<"labels"> | null;
  if (same && same._id !== except) badRequest(`التصنيف «${same.name}» موجود.`);
  return n;
}

export const create = mutation({
  args: { name: v.string(), parentId: v.optional(v.union(v.id("labels"), v.null())), description: v.optional(v.union(v.string(), v.null())), origin: v.optional(v.union(v.literal("user"), v.literal("auto"))) },
  handler: async (ctx, a) => {
    const name = await checkName(ctx, a.name);
    if (a.parentId && !(await ctx.db.get(a.parentId))) notFound("التصنيف الأب غير موجود.");
    const id = await ctx.db.insert("labels", { name, normName: normalize(name), parentId: a.parentId ?? null, description: a.description?.trim() || null, origin: a.origin ?? "user", createdAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.labels.classifyAll, { datasetId: null, cursor: null });
    return { id };
  },
});

export const update = mutation({
  args: { id: v.id("labels"), name: v.optional(v.string()), parentId: v.optional(v.union(v.id("labels"), v.null())), description: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a) => {
    const l = await ctx.db.get(a.id);
    if (!l) notFound("التصنيف غير موجود.");
    const patch: Partial<Doc<"labels">> = {};
    if (a.name !== undefined) {
      patch.name = await checkName(ctx, a.name, a.id);
      patch.normName = normalize(patch.name);
    }
    if (a.description !== undefined) patch.description = a.description?.trim() || null;
    if (a.parentId !== undefined) {
      if (a.parentId === a.id) badRequest("لا يكون التصنيف أباً لنفسه.");
      patch.parentId = a.parentId;
    }
    await ctx.db.patch(a.id, patch);
    if (patch.name !== undefined || patch.description !== undefined) await ctx.scheduler.runAfter(0, internal.labels.classifyAll, { datasetId: null, cursor: null });
    return null;
  },
});

export const remove = mutation({
  args: { id: v.id("labels") },
  handler: async (ctx, { id }) => {
    if (!(await ctx.db.get(id))) notFound("التصنيف غير موجود.");
    for (const rl of await ctx.db.query("recordLabels").withIndex("by_label", (q) => q.eq("labelId", id)).collect()) await ctx.db.delete(rl._id);
    for (const child of await ctx.db.query("labels").collect()) if (child.parentId === id) await ctx.db.patch(child._id, { parentId: null });
    await ctx.db.delete(id);
    return null;
  },
});

export const review = mutation({
  args: { recordLabelId: v.id("recordLabels"), accept: v.boolean() },
  handler: async (ctx, { recordLabelId, accept }) => {
    if (!(await ctx.db.get(recordLabelId))) notFound("الاقتراح غير موجود.");
    await ctx.db.patch(recordLabelId, { status: accept ? "accepted" : "rejected" });
    return null;
  },
});

export async function assignLabel(ctx: { db: any }, recordId: Id<"records">, labelId: Id<"labels">): Promise<void> {
  const r = (await ctx.db.get(recordId)) as Doc<"records"> | null;
  if (!r) notFound("السجل غير موجود.");
  if (!(await ctx.db.get(labelId))) notFound("التصنيف غير موجود.");
  const existing = (await ctx.db.query("recordLabels").withIndex("by_record", (q: any) => q.eq("recordId", recordId).eq("labelId", labelId)).first()) as Doc<"recordLabels"> | null;
  if (existing) await ctx.db.patch(existing._id, { status: "accepted", origin: "user" });
  else await ctx.db.insert("recordLabels", { recordId, datasetId: r.datasetId, labelId, score: 1, origin: "user", status: "accepted", createdAt: Date.now() });
}

export const assign = mutation({
  args: { recordId: v.id("records"), labelId: v.id("labels") },
  handler: async (ctx, { recordId, labelId }) => {
    await assignLabel(ctx, recordId, labelId);
    return null;
  },
});

export const reclassify = mutation({
  args: { datasetId: v.optional(v.union(v.id("datasets"), v.null())) },
  handler: async (ctx, { datasetId }) => {
    if (datasetId && !(await ctx.db.get(datasetId))) notFound("مجموعة البيانات غير موجودة.");
    await ctx.scheduler.runAfter(0, internal.labels.classifyAll, { datasetId: datasetId ?? null, cursor: null });
    return null;
  },
});

/* ------------------------------------------------------ embedding & scoring */

export type LabelVec = { id: Id<"labels">; vector: number[] };

export const forEmbedding = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("labels").collect()).map((l) => ({ id: l._id, text: labelText(l), vectorText: l.vectorText ?? null, vectors: l.vectors ?? {} })),
});

export const setVectors = internalMutation({
  args: { items: v.array(v.object({ id: v.id("labels"), model: v.string(), text: v.string(), vector: v.array(v.float64()) })) },
  handler: async (ctx, { items }) => {
    for (const it of items) {
      const l = await ctx.db.get(it.id);
      if (!l) continue;
      const fresh = l.vectorText === it.text ? (l.vectors ?? {}) : {};
      await ctx.db.patch(it.id, { vectors: { ...fresh, [it.model]: it.vector }, vectorText: it.text });
    }
  },
});

/** Every label with a vector for `model`, embedding the ones that lack one (or changed). */
export async function ensureLabelVectors(ctx: Pick<ActionCtx, "runQuery" | "runMutation">, model: string): Promise<LabelVec[]> {
  if (!isEmbeddingModel(model)) return [];
  const labels = await ctx.runQuery(internal.labels.forEmbedding, {});
  const missing = labels.filter((l) => l.vectorText !== l.text || !l.vectors[model]);
  if (missing.length) {
    const { vectors } = await workerEmbed(model, missing.map((l) => l.text), "document", MODELS[model], { timeoutMs: 120_000 });
    await ctx.runMutation(internal.labels.setVectors, { items: missing.map((l, i) => ({ id: l.id, model, text: l.text, vector: vectors[i]! })) });
  }
  const fresh = new Map(missing.map((l, i) => [l.id as string, i]));
  const out: LabelVec[] = [];
  for (const l of labels) {
    const vec = fresh.has(l.id) ? null : l.vectors[model];
    if (vec) out.push({ id: l.id, vector: vec });
  }
  // the freshly embedded ones
  if (missing.length) {
    const again = await ctx.runQuery(internal.labels.forEmbedding, {});
    for (const l of again) if (fresh.has(l.id) && l.vectors[model]) out.push({ id: l.id, vector: l.vectors[model]! });
  }
  return out;
}

export function classifyVector(centroid: number[], _model: string, labels: LabelVec[], threshold: number): { labelId: Id<"labels">; score: number }[] {
  return labels
    .map((l) => ({ labelId: l.id, score: Math.round(cosine(centroid, l.vector) * 1000) / 1000 }))
    .filter((s) => s.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

/** Replace a record's auto suggestions; accepted / rejected / user rows stay. */
export const setSuggestions = internalMutation({
  args: { items: v.array(v.object({ recordId: v.id("records"), datasetId: v.id("datasets"), suggestions: v.array(v.object({ labelId: v.id("labels"), score: v.number() })) })) },
  handler: async (ctx, { items }) => {
    const now = Date.now();
    for (const it of items) {
      const want = new Map(it.suggestions.map((s) => [s.labelId as string, s.score]));
      const rows = await ctx.db.query("recordLabels").withIndex("by_record", (q) => q.eq("recordId", it.recordId)).collect();
      for (const row of rows) {
        if (row.status !== "suggested") {
          want.delete(row.labelId);
          continue;
        }
        if (want.has(row.labelId)) {
          await ctx.db.patch(row._id, { score: want.get(row.labelId)! });
          want.delete(row.labelId);
        } else await ctx.db.delete(row._id);
      }
      for (const [labelId, score] of want) {
        if (!(await ctx.db.get(labelId as Id<"labels">))) continue;
        await ctx.db.insert("recordLabels", { recordId: it.recordId, datasetId: it.datasetId, labelId: labelId as Id<"labels">, score, origin: "auto", status: "suggested", createdAt: now });
      }
    }
  },
});

/** A page of records with the chunk vectors of one model (for re-classification). */
export const recordVectors = internalQuery({
  args: { datasetId: v.union(v.id("datasets"), v.null()), cursor: v.union(v.string(), v.null()), field: v.string() },
  handler: async (ctx, { datasetId, cursor, field }) => {
    const q = datasetId ? ctx.db.query("records").withIndex("by_dataset", (x) => x.eq("datasetId", datasetId)) : ctx.db.query("records");
    const page = await q.paginate({ numItems: 100, cursor });
    const items: { recordId: Id<"records">; datasetId: Id<"datasets">; vectors: number[][] }[] = [];
    for (const r of page.page) {
      if (r.removedAt || r.status !== "ready" || !r.embedded) continue;
      const chunks = await ctx.db.query("chunks").withIndex("by_record", (x) => x.eq("recordId", r._id)).collect();
      const vectors = chunks.map((c) => (c as Record<string, unknown>)[field] as number[] | undefined).filter((x): x is number[] => Array.isArray(x));
      if (vectors.length) items.push({ recordId: r._id, datasetId: r.datasetId, vectors });
    }
    return { items, isDone: page.isDone, cursor: page.continueCursor };
  },
});

export const classifyAll = internalAction({
  args: { datasetId: v.union(v.id("datasets"), v.null()), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { datasetId, cursor }) => {
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    const model = settings.embeddingModels.find(isEmbeddingModel);
    if (!model) return;
    let labels: LabelVec[];
    try {
      labels = await ensureLabelVectors(ctx, model);
    } catch {
      return; // worker down: records are classified again when they are next processed
    }
    const page = await ctx.runQuery(internal.labels.recordVectors, { datasetId, cursor, field: MODEL_FIELDS[model].field });
    const items = page.items.map((it) => ({ recordId: it.recordId, datasetId: it.datasetId, suggestions: classifyVector(meanVector(it.vectors)!, model, labels, settings.labelThreshold) }));
    if (items.length) await ctx.runMutation(internal.labels.setSuggestions, { items });
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.labels.classifyAll, { datasetId, cursor: page.cursor });
  },
});

/* ------------------------------------------------------------ taxonomy (LLM) */

export const taxonomySamples = internalQuery({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }) => {
    const d = await ctx.db.get(datasetId);
    if (!d) return null;
    const rows = (await ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId)).order("desc").take(60)).filter((r) => !r.removedAt).slice(0, 25);
    const labels = (await ctx.db.query("labels").collect()).map((l) => l.name);
    return { name: d.name, description: d.description, samples: rows.map((r) => `- ${r.title}: ${(r.text || JSON.stringify(r.fields)).replace(/\s+/g, " ").slice(0, 280)}`), labels };
  },
});

const TAXONOMY_SYSTEM =
  "You propose a small classification taxonomy for a dataset in a local Arabic-first data lake. Reply with JSON only: " +
  '{"labels":[{"name":"...","description":"..."}]}. 4 to 10 labels, names short (1-3 words) in the language of the data (Arabic when the data is Arabic), ' +
  "descriptions one sentence. Do not repeat existing labels. Do not invent facts.";

export const suggestTaxonomy = action({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }): Promise<{ suggestions: { name: string; description: string }[] }> => {
    const s = await ctx.runQuery(internal.labels.taxonomySamples, { datasetId });
    if (!s) notFound("مجموعة البيانات غير موجودة.");
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    const providers = envProviders();
    const model = settings.llmModel;
    const provider = (model && findProvider(providers, model)) || providers[0] || null;
    if (!provider || !model) unavailable("لا يوجد نموذج لغوي محلي مُعدّ (LLM_PROVIDERS في ‎.env.local).");
    try {
      const { value } = await chatJson<{ labels?: { name?: unknown; description?: unknown }[] }>(provider, {
        model,
        messages: [
          { role: "system", content: TAXONOMY_SYSTEM },
          { role: "user", content: `Dataset: ${s.name}${s.description ? ` — ${s.description}` : ""}\nExisting labels: ${s.labels.join(", ") || "(none)"}\nSample records:\n${s.samples.join("\n")}` },
        ],
        maxTokens: 2048,
        temperature: 0.2,
        timeoutMs: 180_000,
      });
      const existing = new Set(s.labels.map(normalize));
      const seen = new Set<string>();
      const suggestions = (Array.isArray(value.labels) ? value.labels : [])
        .map((l) => ({ name: typeof l?.name === "string" ? l.name.trim().slice(0, 120) : "", description: typeof l?.description === "string" ? l.description.trim().slice(0, 400) : "" }))
        .filter((l) => l.name && !existing.has(normalize(l.name)) && !seen.has(normalize(l.name)) && seen.add(normalize(l.name)))
        .slice(0, 12);
      return { suggestions };
    } catch (e) {
      if (e instanceof LLMError) unavailable(`تعذّر الوصول إلى النموذج اللغوي: ${e.message}`);
      throw e;
    }
  },
});
