// Database helpers shared by the lake modules: record writes that keep dataset counters right,
// purge of a record's derived data, result shapes (CONTRACT §3), and queue helpers.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { snippetOf } from "./infer";
import type { DatasetLink, RecordSummary, SyncRun } from "./types";

type Rec = Doc<"records">;
type Contribution = { record: number; pending: number; error: number; embedded: number; chunks: number };

function contrib(r: Rec | null): Contribution {
  if (!r || r.removedAt) return { record: 0, pending: 0, error: 0, embedded: 0, chunks: 0 };
  return {
    record: 1,
    pending: r.status === "pending" || r.status === "processing" ? 1 : 0,
    error: r.status === "error" ? 1 : 0,
    embedded: r.status === "ready" && r.embedded ? 1 : 0,
    chunks: r.chunkCount,
  };
}

/** Apply the counter change of one record going from `before` to `after`. */
export async function applyCounts(ctx: MutationCtx, datasetId: Id<"datasets">, before: Rec | null, after: Rec | null): Promise<Doc<"datasets"> | null> {
  const a = contrib(before);
  const b = contrib(after);
  const d = await ctx.db.get(datasetId);
  if (!d) return null;
  if (a.record === b.record && a.pending === b.pending && a.error === b.error && a.embedded === b.embedded && a.chunks === b.chunks) return d;
  const next = {
    recordCount: Math.max(0, d.recordCount + b.record - a.record),
    pendingCount: Math.max(0, d.pendingCount + b.pending - a.pending),
    errorCount: Math.max(0, d.errorCount + b.error - a.error),
    embeddedCount: Math.max(0, d.embeddedCount + b.embedded - a.embedded),
    chunkCount: Math.max(0, (d.chunkCount ?? 0) + b.chunks - a.chunks),
  };
  await ctx.db.patch(datasetId, next);
  return { ...d, ...next };
}

export type NewRecord = Omit<Rec, "_id" | "_creationTime">;

export async function insertRecord(ctx: MutationCtx, data: NewRecord): Promise<Id<"records">> {
  const id = await ctx.db.insert("records", data);
  await applyCounts(ctx, data.datasetId, null, (await ctx.db.get(id))!);
  return id;
}

export async function patchRecord(ctx: MutationCtx, id: Id<"records">, patch: Partial<NewRecord>): Promise<{ before: Rec; after: Rec; dataset: Doc<"datasets"> | null } | null> {
  const before = await ctx.db.get(id);
  if (!before) return null;
  await ctx.db.patch(id, patch);
  const after = (await ctx.db.get(id))!;
  const dataset = await applyCounts(ctx, before.datasetId, before, after);
  return { before, after, dataset };
}

/** Recount a dataset from its records (self-heal after a sync). */
export async function recountDataset(ctx: MutationCtx, datasetId: Id<"datasets">): Promise<void> {
  const c = { recordCount: 0, pendingCount: 0, errorCount: 0, embeddedCount: 0, chunkCount: 0 };
  for await (const r of ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId))) {
    const x = contrib(r);
    c.recordCount += x.record;
    c.pendingCount += x.pending;
    c.errorCount += x.error;
    c.embeddedCount += x.embedded;
    c.chunkCount += x.chunks;
  }
  await ctx.db.patch(datasetId, c);
}

/** Delete everything derived from a record (chunks, body, labels, entities, links). */
export async function purgeDerived(ctx: MutationCtx, recordId: Id<"records">, opts: { labels?: boolean } = {}): Promise<void> {
  for (const c of await ctx.db.query("chunks").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) await ctx.db.delete(c._id);
  for (const b of await ctx.db.query("bodies").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) await ctx.db.delete(b._id);
  for (const e of await ctx.db.query("recordEntities").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) await ctx.db.delete(e._id);
  for (const l of await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", recordId)).collect()) await ctx.db.delete(l._id);
  for (const l of await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", recordId)).collect()) await ctx.db.delete(l._id);
  if (opts.labels !== false) {
    for (const rl of await ctx.db.query("recordLabels").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) await ctx.db.delete(rl._id);
  }
}

/** Delete a record and all it owns (its stored file too). */
export async function deleteRecord(ctx: MutationCtx, r: Rec): Promise<void> {
  await purgeDerived(ctx, r._id);
  if (r.storageId) await ctx.storage.delete(r.storageId).catch(() => undefined);
  await ctx.db.delete(r._id);
}

export async function enqueueProcess(ctx: MutationCtx, recordId: Id<"records">, delayMs = 0): Promise<void> {
  await ctx.components.process.enqueueAction({
    fn: internal.process.run,
    args: { recordId },
    delayMs,
    onComplete: internal.process.settled,
    context: { recordId },
  });
}

/** Label names (accepted + suggested) of a record. */
export async function labelNamesOf(ctx: Pick<QueryCtx, "db">, recordId: Id<"records">): Promise<string[]> {
  const out: string[] = [];
  for (const rl of await ctx.db.query("recordLabels").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) {
    if (rl.status === "rejected") continue;
    const l = await ctx.db.get(rl.labelId);
    if (l) out.push(l.name);
  }
  return out;
}

export function firstFields(fields: Record<string, unknown>, n = 8): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields).slice(0, n)) out[k] = typeof v === "string" && v.length > 300 ? `${v.slice(0, 299)}…` : v;
  return out;
}

export async function recordSummary(ctx: Pick<QueryCtx, "db">, r: Rec): Promise<RecordSummary> {
  return {
    id: r._id,
    datasetId: r.datasetId,
    title: r.title,
    date: r.date,
    status: r.status,
    snippet: snippetOf(r.text || Object.values(r.fields).filter((x) => typeof x === "string").join(" · ")),
    fields: firstFields(r.fields),
    labels: await labelNamesOf(ctx, r._id),
  };
}

export function runView(r: Doc<"syncRuns">): SyncRun {
  return { id: r._id, sourceId: r.sourceId, trigger: r.trigger, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, counts: r.counts, error: r.error, log: r.log };
}

export function datasetLinkView(l: Doc<"datasetLinks">): DatasetLink {
  return { id: l._id, fromDatasetId: l.fromDatasetId, toDatasetId: l.toDatasetId, kind: l.kind, fromField: l.fromField, toField: l.toField, score: l.score, count: l.count, updatedAt: l.updatedAt };
}

export async function lastRunOf(ctx: Pick<QueryCtx, "db">, sourceId: Id<"sources">): Promise<Doc<"syncRuns"> | null> {
  return await ctx.db.query("syncRuns").withIndex("by_source", (q) => q.eq("sourceId", sourceId)).order("desc").first();
}

export function nextRunAt(s: Doc<"sources">): number | null {
  if (!s.enabled || !s.schedule) return null;
  if (!s.lastSyncAt) return Date.now();
  return s.lastSyncAt + s.schedule.everyMinutes * 60_000;
}

export async function sourceSummary(ctx: Pick<QueryCtx, "db">, s: Doc<"sources">) {
  const datasets = await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", s._id)).collect();
  const last = await lastRunOf(ctx, s._id);
  const { currentRunId: _c, _id, _creationTime, ...rest } = s;
  return {
    ...rest,
    id: _id,
    datasetCount: datasets.length,
    recordCount: datasets.reduce((n, d) => n + d.recordCount, 0),
    lastRun: last ? runView(last) : null,
    nextRunAt: nextRunAt(s),
  };
}

export async function topLabelsOf(ctx: Pick<QueryCtx, "db">, datasetId: Id<"datasets"> | null, n = 5): Promise<{ id: string; name: string; count: number }[]> {
  const counts = new Map<string, number>();
  const rows = datasetId ? ctx.db.query("recordLabels").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId)) : ctx.db.query("recordLabels");
  for await (const rl of rows) {
    if (rl.status === "rejected") continue;
    counts.set(rl.labelId, (counts.get(rl.labelId) ?? 0) + 1);
  }
  const out: { id: string; name: string; count: number }[] = [];
  for (const [id, count] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n)) {
    const l = await ctx.db.get(id as Id<"labels">);
    if (l) out.push({ id, name: l.name, count });
  }
  return out;
}

export async function datasetSummary(ctx: Pick<QueryCtx, "db">, d: Doc<"datasets">) {
  const src = await ctx.db.get(d.sourceId);
  const { _id, _creationTime, roleOverrides: _r, mappingEdited: _m, nameEdited: _n, ...rest } = d;
  return { ...rest, id: _id, sourceName: src?.name ?? "", sourceKind: src?.kind ?? "upload", topLabels: await topLabelsOf(ctx, d._id) };
}

export async function datasetLinksOf(ctx: Pick<QueryCtx, "db">, datasetId: Id<"datasets">): Promise<DatasetLink[]> {
  const a = await ctx.db.query("datasetLinks").withIndex("by_from", (q) => q.eq("fromDatasetId", datasetId)).collect();
  const b = await ctx.db.query("datasetLinks").withIndex("by_to", (q) => q.eq("toDatasetId", datasetId)).collect();
  return [...a, ...b].map(datasetLinkView);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function meanVector(vs: number[][]): number[] | null {
  if (!vs.length) return null;
  const out = new Array<number>(vs[0]!.length).fill(0);
  for (const v of vs) for (let i = 0; i < out.length; i++) out[i]! += v[i]!;
  const n = Math.hypot(...out) || 1;
  return out.map((x) => x / n);
}
