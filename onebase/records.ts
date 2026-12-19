// One record: detail, reading its chunks, and related records (CONTRACT §3 Datasets & records).
import { v } from "onebase/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { recordSummary } from "./lib/db";
import type { RecordSummary } from "./lib/types";
import { notFound } from "./lib/types";

export async function recordDetail(ctx: QueryCtx, id: Id<"records">) {
  const r = await ctx.db.get(id);
  if (!r) notFound("السجل غير موجود.");
  const d = await ctx.db.get(r.datasetId);
  const s = await ctx.db.get(r.sourceId);
  const labels = [];
  for (const rl of await ctx.db.query("recordLabels").withIndex("by_record", (q) => q.eq("recordId", id)).collect()) {
    const l = await ctx.db.get(rl.labelId);
    if (l) labels.push({ id: rl._id, labelId: rl.labelId, name: l.name, score: rl.score, origin: rl.origin, status: rl.status });
  }
  const entities = [];
  for (const re of await ctx.db.query("recordEntities").withIndex("by_record", (q) => q.eq("recordId", id)).collect()) {
    const e = await ctx.db.get(re.entityId);
    if (e) entities.push({ id: e._id, name: e.name, type: e.type });
  }
  const out = (await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", id)).collect()).length;
  const inc = (await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", id)).collect()).length;
  const { _id, _creationTime, indexedHash: _h, attempts: _a, embedded, ...rest } = r;
  return {
    ...rest,
    id: _id,
    embedded: !!embedded,
    datasetName: d?.name ?? "",
    sourceName: s?.name ?? "",
    labels,
    entities,
    linkCount: out + inc,
    fileUrl: r.storageId ? await ctx.storage.getUrl(r.storageId) : null,
  };
}

export const get = query({ args: { id: v.id("records") }, handler: (ctx, { id }) => recordDetail(ctx, id) });

export async function readRecord(ctx: QueryCtx, a: { id: Id<"records">; offset?: number | null; limit?: number | null }) {
  const r = await ctx.db.get(a.id);
  if (!r) notFound("السجل غير موجود.");
  const offset = Math.max(0, Math.floor(a.offset ?? 0));
  const limit = Math.min(Math.max(Math.floor(a.limit ?? 20), 1), 100);
  const all = await ctx.db.query("chunks").withIndex("by_record", (q) => q.eq("recordId", a.id)).collect();
  return {
    recordId: r._id,
    title: r.title,
    chunks: all.slice(offset, offset + limit).map((c) => ({ ordinal: c.ordinal, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null })),
    total: all.length,
  };
}

export const read = query({
  args: { id: v.id("records"), offset: v.optional(v.union(v.number(), v.null())), limit: v.optional(v.union(v.number(), v.null())) },
  handler: (ctx, a) => readRecord(ctx, a),
});

type Rel = { record: RecordSummary; kind: "semantic" | "entity" | "field" | "manual"; score: number; why: string | null };

/** Records with `fields[field] == value`, trying the value as given, as string and as number. */
async function byFieldValue(ctx: QueryCtx, datasetId: Id<"datasets">, field: string, value: unknown, limit: number): Promise<Doc<"records">[]> {
  if (value === null || value === undefined || value === "" || typeof value === "object") return [];
  const variants: unknown[] = [value, String(value)];
  const n = Number(value);
  if (Number.isFinite(n) && String(value).trim() !== "") variants.push(n);
  const uniq = [...new Set(variants.map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x) as unknown);
  return (
    await ctx.db
      .query("records")
      .withIndex("by_dataset", (q) => q.eq("datasetId", datasetId))
      .filter((q) => q.or(...uniq.map((x) => q.eq(q.field(`fields.${field}`), x as never))))
      .take(limit + 5)
  ).filter((r) => !r.removedAt);
}

export async function relatedRecords(ctx: QueryCtx, a: { id: Id<"records">; limit?: number | null }): Promise<{ items: Rel[] }> {
  const r = await ctx.db.get(a.id);
  if (!r) notFound("السجل غير موجود.");
  const limit = Math.min(Math.max(Math.floor(a.limit ?? 20), 1), 100);
  const best = new Map<string, { rec: Doc<"records">; kind: Rel["kind"]; score: number; why: string | null }>();
  const add = (rec: Doc<"records"> | null, kind: Rel["kind"], score: number, why: string | null) => {
    if (!rec || rec._id === r._id || rec.removedAt) return;
    const cur = best.get(rec._id);
    if (!cur || score > cur.score) best.set(rec._id, { rec, kind, score, why });
  };
  // 1. stored links (semantic, manual)
  for (const l of await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", r._id)).collect()) add(await ctx.db.get(l.toId), l.kind, l.score, l.why);
  for (const l of await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", r._id)).collect()) add(await ctx.db.get(l.fromId), l.kind, l.score, l.why);
  // 2. field-value matches along dataset field links, both directions
  const names = new Map<string, string>();
  const dsName = async (id: Id<"datasets">) => {
    if (!names.has(id)) names.set(id, (await ctx.db.get(id))?.name ?? "");
    return names.get(id)!;
  };
  for (const dl of await ctx.db.query("datasetLinks").withIndex("by_from", (q) => q.eq("fromDatasetId", r.datasetId)).collect()) {
    if (dl.kind !== "field" || !dl.fromField || !dl.toField) continue;
    const val = r.fields[dl.fromField];
    for (const x of await byFieldValue(ctx, dl.toDatasetId, dl.toField, val, 10)) add(x, "field", 1, `${dl.fromField} = ${await dsName(dl.toDatasetId)}.${dl.toField} (${String(val)})`);
  }
  for (const dl of await ctx.db.query("datasetLinks").withIndex("by_to", (q) => q.eq("toDatasetId", r.datasetId)).collect()) {
    if (dl.kind !== "field" || !dl.fromField || !dl.toField) continue;
    const val = r.fields[dl.toField];
    for (const x of await byFieldValue(ctx, dl.fromDatasetId, dl.fromField, val, 20)) add(x, "field", 0.95, `${await dsName(dl.fromDatasetId)}.${dl.fromField} = ${dl.toField} (${String(val)})`);
  }
  // 3. shared entities
  for (const re of await ctx.db.query("recordEntities").withIndex("by_record", (q) => q.eq("recordId", r._id)).collect()) {
    const e = await ctx.db.get(re.entityId);
    const others = await ctx.db.query("recordEntities").withIndex("by_entity", (q) => q.eq("entityId", re.entityId)).take(6);
    for (const o of others) if (o.recordId !== r._id) add(await ctx.db.get(o.recordId), "entity", 0.5, e ? `${e.type}: ${e.name}` : null);
  }
  const sorted = [...best.values()].sort((x, y) => y.score - x.score).slice(0, limit);
  const items: Rel[] = [];
  for (const s of sorted) items.push({ record: await recordSummary(ctx, s.rec), kind: s.kind, score: Math.round(s.score * 1000) / 1000, why: s.why });
  return { items };
}

export const related = query({
  args: { id: v.id("records"), limit: v.optional(v.union(v.number(), v.null())) },
  handler: (ctx, a) => relatedRecords(ctx, a),
});
