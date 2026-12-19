// Sources (CONTRACT §3 Sources): declare, test, sync, cancel and remove data sources.
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, mutation, query } from "./_generated/server";
import { connectorOf, testConnector } from "./lib/connectors";
import { lastRunOf, datasetSummary, deleteRecord, runView, sourceSummary } from "./lib/db";
import { isSecretRef, secretNames, secretValue } from "./lib/env";
import { badRequest, notFound, SOURCE_KINDS, type SourceKind } from "./lib/types";
import { startSync } from "./sync";

const kindV = v.union(v.literal("folder"), v.literal("upload"), v.literal("url"), v.literal("rest_api"), v.literal("sqlite"), v.literal("postgres"));
const scheduleV = v.union(v.object({ everyMinutes: v.number() }), v.null());

function checkSecretRef(ref: string | null | undefined): void {
  if (ref && !isSecretRef(ref)) badRequest("اسم المتغير السري يجب أن يبدأ بـ LAKE_SECRET_ (حروف وأرقام و _ فقط).");
}
function checkSchedule(s: { everyMinutes: number } | null | undefined): void {
  if (s && !(Number.isFinite(s.everyMinutes) && s.everyMinutes >= 1 && s.everyMinutes <= 60 * 24 * 31)) badRequest("فترة المزامنة بين دقيقة و31 يوماً.");
}
function checkConfig(kind: string, config: unknown): void {
  const c = connectorOf(kind);
  if (!c) badRequest(`نوع مصدر غير معروف: ${kind}`);
  const err = c.validate(config ?? {});
  if (err) badRequest(err);
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const out = [];
    for (const s of await ctx.db.query("sources").withIndex("by_createdAt").order("desc").collect()) out.push(await sourceSummary(ctx, s));
    return out;
  },
});

export const get = query({
  args: { id: v.id("sources") },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.get(id);
    if (!s) notFound("المصدر غير موجود.");
    const datasets = [];
    for (const d of await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", id)).collect()) datasets.push(await datasetSummary(ctx, d));
    return { ...(await sourceSummary(ctx, s)), datasets };
  },
});

export async function createSource(
  ctx: Parameters<typeof startSync>[0],
  a: { name: string; kind: SourceKind; config: unknown; secretRef?: string | null; schedule?: { everyMinutes: number } | null },
  opts: { sync?: boolean } = {},
): Promise<Id<"sources">> {
  const name = a.name.trim();
  if (!name) badRequest("اكتب اسماً للمصدر.");
  if (!SOURCE_KINDS.includes(a.kind)) badRequest(`نوع مصدر غير معروف: ${a.kind}`);
  checkConfig(a.kind, a.config);
  checkSecretRef(a.secretRef);
  checkSchedule(a.schedule);
  if (connectorOf(a.kind)!.secret === "required" && !a.secretRef) badRequest("هذا المصدر يحتاج اسم متغير سري (LAKE_SECRET_…).");
  const now = Date.now();
  const id = await ctx.db.insert("sources", {
    name,
    kind: a.kind,
    config: a.config ?? {},
    secretRef: a.secretRef ?? null,
    schedule: a.schedule ?? null,
    enabled: true,
    status: "idle",
    lastSyncAt: null,
    lastError: null,
    currentRunId: null,
    createdAt: now,
    updatedAt: now,
  });
  if (opts.sync !== false) await startSync(ctx, id, "manual");
  return id;
}

export const create = mutation({
  args: { name: v.string(), kind: kindV, config: v.any(), secretRef: v.optional(v.union(v.string(), v.null())), schedule: v.optional(scheduleV) },
  handler: async (ctx, a) => ({ id: await createSource(ctx, a) }),
});

export const update = mutation({
  args: {
    id: v.id("sources"),
    name: v.optional(v.string()),
    config: v.optional(v.any()),
    secretRef: v.optional(v.union(v.string(), v.null())),
    schedule: v.optional(scheduleV),
    enabled: v.optional(v.boolean()),
  },
  handler: async (ctx, { id, ...p }) => {
    const s = await ctx.db.get(id);
    if (!s) notFound("المصدر غير موجود.");
    if (p.name !== undefined && !p.name.trim()) badRequest("اكتب اسماً للمصدر.");
    if (p.config !== undefined) checkConfig(s.kind, p.config);
    checkSecretRef(p.secretRef);
    checkSchedule(p.schedule);
    const patch = Object.fromEntries(Object.entries({ ...p, name: p.name?.trim() }).filter(([, x]) => x !== undefined));
    await ctx.db.patch(id, { ...patch, updatedAt: Date.now() });
    return null;
  },
});

export const remove = mutation({
  args: { id: v.id("sources") },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.get(id);
    if (!s) notFound("المصدر غير موجود.");
    if (s.currentRunId) {
      const run = await ctx.db.get(s.currentRunId);
      if (run?.queueItemId && run.status === "running") await ctx.components.sync.cancel({ id: run.queueItemId }).catch(() => undefined);
    }
    for (const d of await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", id)).collect()) {
      for (const l of await ctx.db.query("datasetLinks").withIndex("by_from", (q) => q.eq("fromDatasetId", d._id)).collect()) await ctx.db.delete(l._id);
      for (const l of await ctx.db.query("datasetLinks").withIndex("by_to", (q) => q.eq("toDatasetId", d._id)).collect()) await ctx.db.delete(l._id);
      await ctx.db.delete(d._id);
    }
    for (const r of await ctx.db.query("syncRuns").withIndex("by_source", (q) => q.eq("sourceId", id)).collect()) await ctx.db.delete(r._id);
    await ctx.db.delete(id);
    // records can be many: delete them in batches after this mutation
    await ctx.scheduler.runAfter(0, internal.sources.purgeRecords, { sourceId: id });
    return null;
  },
});

export const purgeRecords = internalMutation({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const batch = await ctx.db.query("records").withIndex("by_source", (q) => q.eq("sourceId", sourceId)).take(200);
    for (const r of batch) await deleteRecord(ctx, r);
    if (batch.length === 200) await ctx.scheduler.runAfter(0, internal.sources.purgeRecords, { sourceId });
  },
});

export const test = action({
  args: { kind: kindV, config: v.any(), secretRef: v.optional(v.union(v.string(), v.null())) },
  handler: async (_ctx, a) => {
    if (a.secretRef && !isSecretRef(a.secretRef)) return { ok: false, error: "اسم المتغير السري يجب أن يبدأ بـ LAKE_SECRET_.", datasets: [] };
    const secret = secretValue(a.secretRef);
    if (a.secretRef && !secret) return { ok: false, error: `المتغير ${a.secretRef} غير موجود في ‎.env.local.`, datasets: [] };
    return await testConnector(a.kind, a.config ?? {}, secret);
  },
});

export const sync = mutation({
  args: { id: v.id("sources") },
  handler: async (ctx, { id }) => ({ runId: await startSync(ctx, id, "manual") }),
});

export const syncFromMcp = internalMutation({
  args: { id: v.id("sources") },
  handler: async (ctx, { id }) => ({ runId: await startSync(ctx, id, "mcp") }),
});

export const cancel = mutation({
  args: { id: v.id("sources") },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.get(id);
    if (!s) notFound("المصدر غير موجود.");
    const run = s.currentRunId ? await ctx.db.get(s.currentRunId) : await lastRunOf(ctx, id);
    if (run && run.status === "running") {
      if (run.queueItemId) await ctx.components.sync.cancel({ id: run.queueItemId }).catch(() => undefined);
      await ctx.db.patch(run._id, { status: "cancelled", cancelRequested: true, finishedAt: Date.now(), log: [...run.log, "أُلغيت المزامنة."].slice(-200) });
    }
    await ctx.db.patch(id, { status: "idle", currentRunId: null, updatedAt: Date.now() });
    return null;
  },
});

export const runs = query({
  args: { id: v.id("sources"), limit: v.optional(v.number()) },
  handler: async (ctx, { id, limit }) => {
    const n = Math.min(Math.max(limit ?? 20, 1), 200);
    return (await ctx.db.query("syncRuns").withIndex("by_source", (q) => q.eq("sourceId", id)).order("desc").take(n)).map(runView);
  },
});

export const run = query({
  args: { runId: v.id("syncRuns") },
  handler: async (ctx, { runId }) => {
    const r = await ctx.db.get(runId);
    if (!r) notFound("سجل المزامنة غير موجود.");
    return runView(r);
  },
});

export const secrets = query({
  args: {},
  handler: async () => ({ names: secretNames() }),
});
