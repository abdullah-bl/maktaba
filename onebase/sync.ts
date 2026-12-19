// The sync engine (CONTRACT §2): one queued action per source run. Read the connector → upsert
// records by (datasetId, externalId) + contentHash → mark vanished rows removed (full reads only)
// → infer schema, store cursor and counts → write the syncRuns row → processing is queued per
// changed record. A source never runs twice at once; a cron starts sources whose schedule is due.
import { onCompleteArgs } from "onebase/components/work-queue";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { connectorOf } from "./lib/connectors";
import type { Row } from "./lib/connectors/types";
import { enqueueProcess, insertRecord, nextRunAt, patchRecord, purgeDerived, recountDataset } from "./lib/db";
import { secretValue } from "./lib/env";
import { DOCUMENT_MAPPING, DOCUMENT_SCHEMA, inferFields, mappingFromSchema, mergeSchema, titleOf } from "./lib/infer";
import { type Counts, type Mapping, notFound, ZERO_COUNTS } from "./lib/types";

const MAX_LOG = 200;
type Trigger = "schedule" | "manual" | "mcp";

/** Start a run unless one is already going; returns the run id either way. */
export async function startSync(ctx: MutationCtx, sourceId: Id<"sources">, trigger: Trigger): Promise<Id<"syncRuns">> {
  const s = await ctx.db.get(sourceId);
  if (!s) notFound("المصدر غير موجود.");
  if (s.status === "syncing" && s.currentRunId) {
    const cur = await ctx.db.get(s.currentRunId);
    if (cur && cur.status === "running") return cur._id;
  }
  const now = Date.now();
  const runId = await ctx.db.insert("syncRuns", {
    sourceId,
    trigger,
    status: "running",
    startedAt: now,
    finishedAt: null,
    counts: { ...ZERO_COUNTS },
    error: null,
    log: [`${new Date(now).toISOString()} بدأت المزامنة (${trigger === "schedule" ? "مجدولة" : trigger === "mcp" ? "من وكيل MCP" : "يدوية"})`],
  });
  const itemId = await ctx.components.sync.enqueueAction({ fn: internal.sync.run, args: { runId }, onComplete: internal.sync.settled, context: { runId } });
  await ctx.db.patch(runId, { queueItemId: String(itemId) });
  await ctx.db.patch(sourceId, { status: "syncing", currentRunId: runId, updatedAt: now });
  return runId;
}

/** Cron (every minute): start every enabled source whose schedule is due. */
export const tick = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let started = 0;
    for (const s of await ctx.db.query("sources").collect()) {
      if (!s.enabled || !s.schedule || s.status === "syncing") continue;
      const due = nextRunAt(s);
      if (due !== null && due <= now) {
        await startSync(ctx, s._id, "schedule");
        started++;
      }
    }
    return { started };
  },
});

export const job = internalQuery({
  args: { runId: v.id("syncRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const source = await ctx.db.get(run.sourceId);
    if (!source) return null;
    const datasets = await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", source._id)).collect();
    return { run, source, cursors: Object.fromEntries(datasets.map((d) => [d.key, d.cursor])) as Record<string, string | null> };
  },
});

export const isCancelled = internalQuery({
  args: { runId: v.id("syncRuns") },
  handler: async (ctx, { runId }) => {
    const r = await ctx.db.get(runId);
    return !r || r.status !== "running" || !!r.cancelRequested;
  },
});

export const ensureDataset = internalMutation({
  args: { sourceId: v.id("sources"), key: v.string(), name: v.string(), kind: v.union(v.literal("documents"), v.literal("table")) },
  handler: async (ctx, a) => {
    const found = await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", a.sourceId).eq("key", a.key)).first();
    if (found) return found._id;
    return await insertDataset(ctx, a);
  },
});

export async function insertDataset(
  ctx: MutationCtx,
  a: { sourceId: Id<"sources">; key: string; name: string; kind: "documents" | "table"; roleOverrides?: Record<string, "id" | "title" | "text" | "date" | "category" | null>; mapping?: Mapping },
): Promise<Id<"datasets">> {
  const now = Date.now();
  return await ctx.db.insert("datasets", {
    sourceId: a.sourceId,
    key: a.key,
    name: a.name,
    description: null,
    kind: a.kind,
    schema: a.kind === "documents" ? DOCUMENT_SCHEMA : [],
    mapping: a.mapping ?? (a.kind === "documents" ? DOCUMENT_MAPPING : { idField: null, titleField: null, textFields: [], dateField: null }),
    embed: true,
    recordCount: 0,
    embeddedCount: 0,
    pendingCount: 0,
    errorCount: 0,
    cursor: null,
    lastSyncAt: null,
    ...(a.roleOverrides ? { roleOverrides: a.roleOverrides } : {}),
    createdAt: now,
    updatedAt: now,
  });
}

const rowV = v.object({
  externalId: v.string(),
  contentHash: v.string(),
  fields: v.record(v.string(), v.any()),
  title: v.optional(v.string()),
  filename: v.optional(v.string()),
  mimeType: v.optional(v.string()),
  hasFile: v.boolean(),
});

/**
 * Upsert one batch. New and changed rows go `pending`; rows without a file are queued for
 * processing here, rows with one after the action has stored the bytes (setFile).
 */
export const upsertBatch = internalMutation({
  args: { datasetId: v.id("datasets"), idField: v.union(v.string(), v.null()), rows: v.array(rowV) },
  handler: async (ctx, { datasetId, idField, rows }) => {
    let d = await ctx.db.get(datasetId);
    if (!d) return { added: 0, updated: 0, unchanged: 0, changed: [] as { recordId: Id<"records">; externalId: string }[] };
    // first rows of a table dataset: infer the schema now so titles and text are right from the start
    if (d.kind === "table" && !d.schema.length && rows.length) {
      const schema = mergeSchema(inferFields(rows.map((r) => r.fields), { idField }), d.roleOverrides);
      await ctx.db.patch(datasetId, { schema, mapping: d.mappingEdited ? d.mapping : mappingFromSchema(schema), updatedAt: Date.now() });
      d = (await ctx.db.get(datasetId))!;
    }
    const now = Date.now();
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    const changed: { recordId: Id<"records">; externalId: string }[] = [];
    for (const row of rows) {
      const title = d.kind === "table" ? titleOf(row.fields, d.mapping, row.title ?? `${d.name} ${row.externalId}`) : (row.title ?? row.externalId).slice(0, 300);
      const existing = await ctx.db.query("records").withIndex("by_dataset_external", (q) => q.eq("datasetId", datasetId).eq("externalId", row.externalId)).first();
      if (existing && existing.contentHash === row.contentHash && !existing.removedAt) {
        unchanged++;
        continue;
      }
      let recordId: Id<"records">;
      if (!existing) {
        recordId = await insertRecord(ctx, {
          datasetId,
          sourceId: d.sourceId,
          externalId: row.externalId,
          contentHash: row.contentHash,
          title,
          fields: row.fields,
          text: "",
          date: null,
          status: "pending",
          stage: row.hasFile ? "fetch" : null,
          error: null,
          chunkCount: 0,
          storageId: null,
          mimeType: row.mimeType ?? null,
          filename: row.filename ?? null,
          pageCount: null,
          language: null,
          removedAt: null,
          createdAt: now,
          updatedAt: now,
          indexedAt: null,
          indexedHash: null,
          embedded: false,
          attempts: 0,
        });
        added++;
      } else {
        recordId = existing._id;
        await patchRecord(ctx, recordId, {
          contentHash: row.contentHash,
          title,
          fields: row.fields,
          status: "pending",
          stage: row.hasFile ? "fetch" : null,
          error: null,
          removedAt: null,
          mimeType: row.mimeType ?? existing.mimeType,
          filename: row.filename ?? existing.filename,
          updatedAt: now,
          attempts: 0,
        });
        updated++;
      }
      changed.push({ recordId, externalId: row.externalId });
      if (!row.hasFile) await enqueueProcess(ctx, recordId);
    }
    return { added, updated, unchanged, changed };
  },
});

export const setFile = internalMutation({
  args: { recordId: v.id("records"), storageId: v.id("_storage") },
  handler: async (ctx, { recordId, storageId }) => {
    const r = await ctx.db.get(recordId);
    if (!r) {
      await ctx.storage.delete(storageId);
      return;
    }
    if (r.storageId && r.storageId !== storageId) await ctx.storage.delete(r.storageId).catch(() => undefined);
    await patchRecord(ctx, recordId, { storageId, stage: null });
    await enqueueProcess(ctx, recordId);
  },
});

export const fileFailed = internalMutation({
  args: { recordId: v.id("records"), error: v.string() },
  handler: async (ctx, { recordId, error }) => {
    await patchRecord(ctx, recordId, { status: "error", stage: null, error: error.slice(0, 500), updatedAt: Date.now() });
  },
});

export const liveIds = internalQuery({
  args: { datasetId: v.id("datasets"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { datasetId, cursor }) => {
    const page = await ctx.db.query("records").withIndex("by_dataset_external", (q) => q.eq("datasetId", datasetId)).paginate({ numItems: 2000, cursor });
    return { items: page.page.filter((r) => !r.removedAt).map((r) => ({ id: r._id, externalId: r.externalId })), isDone: page.isDone, cursor: page.continueCursor };
  },
});

export const markRemoved = internalMutation({
  args: { ids: v.array(v.id("records")) },
  handler: async (ctx, { ids }) => {
    const now = Date.now();
    for (const id of ids) {
      await purgeDerived(ctx, id);
      await patchRecord(ctx, id, { removedAt: now, chunkCount: 0, embedded: false, indexedHash: null, updatedAt: now });
    }
  },
});

/** Re-infer a table's schema from stored records; keep user edits; re-queue when the mapping changed. */
export const finishDataset = internalMutation({
  args: { datasetId: v.id("datasets"), cursor: v.optional(v.union(v.string(), v.null())), idField: v.union(v.string(), v.null()) },
  handler: async (ctx, { datasetId, cursor, idField }) => {
    const d = await ctx.db.get(datasetId);
    if (!d) return;
    const patch: Partial<Doc<"datasets">> = { lastSyncAt: Date.now(), updatedAt: Date.now() };
    if (cursor !== undefined) patch.cursor = cursor;
    let requeue = false;
    if (d.kind === "table") {
      const rows = (await ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId)).order("desc").take(1000)).filter((r) => !r.removedAt).map((r) => r.fields);
      if (rows.length) {
        const schema = mergeSchema(inferFields(rows, { idField }), d.roleOverrides);
        patch.schema = schema;
        if (!d.mappingEdited) {
          const m = mappingFromSchema(schema);
          if (JSON.stringify(m) !== JSON.stringify(d.mapping)) {
            patch.mapping = m;
            requeue = d.mapping.titleField !== null || d.mapping.textFields.length > 0;
          }
        }
      }
    }
    await ctx.db.patch(datasetId, patch);
    await recountDataset(ctx, datasetId);
    if (requeue) await ctx.scheduler.runAfter(0, internal.datasets.requeue, { datasetId, cursor: null });
  },
});

export const finish = internalMutation({
  args: { runId: v.id("syncRuns"), status: v.union(v.literal("ok"), v.literal("error")), counts: v.any(), log: v.array(v.string()), error: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const run = await ctx.db.get(a.runId);
    if (!run) return;
    const now = Date.now();
    const cancelled = run.status === "cancelled";
    await ctx.db.patch(a.runId, {
      status: cancelled ? "cancelled" : a.status,
      finishedAt: run.finishedAt ?? now,
      counts: a.counts as Counts,
      error: a.error,
      log: [...run.log, ...a.log].slice(-MAX_LOG),
    });
    const s = await ctx.db.get(run.sourceId);
    if (s && (s.currentRunId === a.runId || s.currentRunId === null)) {
      await ctx.db.patch(s._id, {
        status: cancelled ? "idle" : a.status === "ok" ? "idle" : "error",
        currentRunId: null,
        lastSyncAt: now,
        lastError: a.status === "error" ? a.error : null,
        updatedAt: now,
      });
    }
    if (a.status === "ok" && !cancelled) await ctx.scheduler.runAfter(0, internal.links.recomputeSource, { sourceId: run.sourceId });
  },
});

/** Queue callback: a run that died (timeout, crash, cancel) must not leave the source "syncing". */
export const settled = internalMutation({
  args: onCompleteArgs(v.object({ runId: v.id("syncRuns") })),
  handler: async (ctx, { context, result }) => {
    const run = await ctx.db.get(context.runId);
    if (!run || run.status !== "running") return;
    const error = result.kind === "failed" ? `توقفت المزامنة بخطأ غير متوقع: ${String(result.error).slice(0, 300)}` : result.kind === "canceled" ? null : null;
    if (result.kind === "success") return;
    await ctx.db.patch(run._id, { status: result.kind === "canceled" ? "cancelled" : "error", finishedAt: Date.now(), error, log: [...run.log, error ?? "أُلغيت المزامنة."].slice(-MAX_LOG) });
    const s = await ctx.db.get(run.sourceId);
    if (s && s.currentRunId === run._id) await ctx.db.patch(s._id, { status: result.kind === "canceled" ? "idle" : "error", currentRunId: null, lastError: error, updatedAt: Date.now() });
  },
});

/* ------------------------------------------------------------------ the run */

type DsState = { id: Id<"datasets">; full: boolean; partial: boolean; seen: Set<string> | null; cursor: string | null | undefined };

function stamp(line: string): string {
  return `${new Date().toISOString().slice(11, 19)} ${line}`;
}

export const run = internalAction({
  args: { runId: v.id("syncRuns") },
  expectedMs: 5 * 60_000,
  handler: async (ctx, { runId }): Promise<void> => {
    const j = await ctx.runQuery(internal.sync.job, { runId });
    if (!j || j.run.status !== "running") return;
    const { source } = j;
    const counts: Counts = { ...ZERO_COUNTS };
    const log: string[] = [];
    const say = (l: string) => {
      log.push(stamp(l));
      if (log.length > MAX_LOG) log.shift();
    };
    const connector = connectorOf(source.kind);
    const done = async (status: "ok" | "error", error: string | null) => {
      if (error) say(`خطأ: ${error}`);
      else say(`انتهت: ${counts.seen} مقروءة · ${counts.added} جديدة · ${counts.updated} محدثة · ${counts.unchanged} دون تغيير · ${counts.removed} محذوفة · ${counts.failed} فشلت`);
      await ctx.runMutation(internal.sync.finish, { runId, status, counts, log, error });
    };
    if (!connector) return await done("error", `نوع مصدر غير معروف: ${source.kind}`);
    const secret = secretValue(source.secretRef);
    if (connector.secret === "required" && !secret) return await done("error", `المتغير السري ${source.secretRef ?? "(غير محدد)"} غير موجود في البيئة.`);

    const states = new Map<string, DsState>();
    const idField = (key: string): string | null => {
      if (source.kind === "sqlite" || source.kind === "postgres") return (source.config.tables as { name: string; idColumn: string }[]).find((t) => t.name === key)?.idColumn ?? null;
      if (source.kind === "rest_api") return source.config.idField ?? null;
      return null;
    };
    try {
      let batches = 0;
      for await (const ev of connector.read(source.config, secret, { cursors: j.cursors })) {
        if (ev.type === "dataset") {
          const id = await ctx.runMutation(internal.sync.ensureDataset, { sourceId: source._id, key: ev.dataset.key, name: ev.dataset.name, kind: ev.dataset.kind });
          states.set(ev.dataset.key, { id, full: ev.dataset.full, partial: false, seen: ev.dataset.full ? new Set() : null, cursor: undefined });
          say(`مجموعة البيانات «${ev.dataset.name}»${ev.dataset.full ? " (قراءة كاملة)" : " (قراءة تزايدية)"}`);
        } else if (ev.type === "rows") {
          const st = states.get(ev.key);
          if (!st) continue;
          counts.seen += ev.rows.length;
          for (const r of ev.rows) st.seen?.add(r.externalId);
          const res = await upsert(ctx, st.id, idField(ev.key), ev.rows);
          counts.added += res.added;
          counts.updated += res.updated;
          counts.unchanged += res.unchanged;
          counts.failed += res.failed;
          for (const l of res.lines) say(l);
          if (++batches % 5 === 0 && (await ctx.runQuery(internal.sync.isCancelled, { runId }))) {
            say("أوقفت المزامنة بطلب الإلغاء.");
            return await done("ok", null);
          }
        } else if (ev.type === "cursor") {
          const st = states.get(ev.key);
          if (st) st.cursor = ev.cursor;
        } else if (ev.type === "failed") {
          counts.failed += ev.count;
          say(ev.line);
        } else if (ev.type === "partial") {
          const st = states.get(ev.key);
          if (st) st.partial = true;
          say(ev.line);
        } else if (ev.type === "log") say(ev.line);
      }
      // vanished rows (full reads only)
      for (const [key, st] of states) {
        if (st.full && !st.partial && st.seen) {
          let cursor: string | null = null;
          const gone: Id<"records">[] = [];
          for (;;) {
            const page: { items: { id: Id<"records">; externalId: string }[]; isDone: boolean; cursor: string } = await ctx.runQuery(internal.sync.liveIds, { datasetId: st.id, cursor });
            for (const r of page.items) if (!st.seen.has(r.externalId)) gone.push(r.id);
            if (page.isDone) break;
            cursor = page.cursor;
          }
          for (let i = 0; i < gone.length; i += 100) await ctx.runMutation(internal.sync.markRemoved, { ids: gone.slice(i, i + 100) });
          counts.removed += gone.length;
          if (gone.length) say(`${key}: ${gone.length} صفاً لم يعد موجوداً في المصدر`);
        }
        await ctx.runMutation(internal.sync.finishDataset, { datasetId: st.id, ...(st.cursor !== undefined ? { cursor: st.cursor } : {}), idField: idField(key) });
      }
      await done("ok", null);
    } catch (e) {
      await done("error", e instanceof Error ? e.message : String(e));
    }
  },
});

async function upsert(ctx: ActionCtx, datasetId: Id<"datasets">, idField: string | null, rows: Row[]): Promise<{ added: number; updated: number; unchanged: number; failed: number; lines: string[] }> {
  const res = await ctx.runMutation(internal.sync.upsertBatch, {
    datasetId,
    idField,
    rows: rows.map((r) => ({ externalId: r.externalId, contentHash: r.contentHash, fields: r.fields, title: r.title, filename: r.filename, mimeType: r.mimeType, hasFile: !!r.file })),
  });
  let failed = 0;
  const lines: string[] = [];
  const byId = new Map(rows.map((r) => [r.externalId, r]));
  for (const c of res.changed) {
    const row = byId.get(c.externalId);
    if (!row?.file) continue;
    try {
      const f = await row.file();
      const storageId = await ctx.storage.store(new Blob([f.bytes], { type: f.mimeType }));
      await ctx.runMutation(internal.sync.setFile, { recordId: c.recordId, storageId });
    } catch (e) {
      failed++;
      const msg = `تعذّرت قراءة ${row.filename ?? row.externalId}: ${(e as Error).message}`;
      lines.push(msg);
      await ctx.runMutation(internal.sync.fileFailed, { recordId: c.recordId, error: msg });
    }
  }
  return { added: res.added, updated: res.updated, unchanged: res.unchanged, failed, lines };
}
