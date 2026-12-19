// Datasets & records listing (CONTRACT §3 Datasets & records).
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import { datasetLinksOf, datasetSummary, enqueueProcess, patchRecord, recordSummary } from "./lib/db";
import { mappingFromSchema } from "./lib/infer";
import { badRequest, type FieldRole, type Mapping, notFound } from "./lib/types";
import { applyWhere, type Where } from "./lib/where";

export const list = query({
  args: { sourceId: v.optional(v.union(v.id("sources"), v.null())) },
  handler: async (ctx, { sourceId }) => {
    const rows = sourceId ? await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", sourceId)).collect() : await ctx.db.query("datasets").collect();
    const out = [];
    for (const d of rows) out.push(await datasetSummary(ctx, d));
    return out;
  },
});

export const get = query({
  args: { id: v.id("datasets") },
  handler: async (ctx, { id }) => {
    const d = await ctx.db.get(id);
    if (!d) notFound("مجموعة البيانات غير موجودة.");
    return { ...(await datasetSummary(ctx, d)), links: await datasetLinksOf(ctx, id) };
  },
});

const roleV = v.union(v.literal("id"), v.literal("title"), v.literal("text"), v.literal("date"), v.literal("category"), v.null());
const mappingV = v.object({
  idField: v.union(v.string(), v.null()),
  titleField: v.union(v.string(), v.null()),
  textFields: v.array(v.string()),
  dateField: v.union(v.string(), v.null()),
});

export const update = mutation({
  args: {
    id: v.id("datasets"),
    name: v.optional(v.string()),
    description: v.optional(v.union(v.string(), v.null())),
    mapping: v.optional(mappingV),
    embed: v.optional(v.boolean()),
    fieldRoles: v.optional(v.record(v.string(), roleV)),
  },
  handler: async (ctx, a) => {
    const d = await ctx.db.get(a.id);
    if (!d) notFound("مجموعة البيانات غير موجودة.");
    const patch: Partial<Doc<"datasets">> = { updatedAt: Date.now() };
    if (a.name !== undefined) {
      if (!a.name.trim()) badRequest("اكتب اسماً لمجموعة البيانات.");
      patch.name = a.name.trim();
      patch.nameEdited = true;
    }
    if (a.description !== undefined) patch.description = a.description?.trim() || null;
    let requeue = false;
    const names = new Set(d.schema.map((f) => f.name));
    if (a.fieldRoles) {
      for (const k of Object.keys(a.fieldRoles)) if (!names.has(k)) badRequest(`لا يوجد حقل باسم «${k}».`);
      const overrides: Record<string, FieldRole> = { ...(d.roleOverrides ?? {}), ...a.fieldRoles };
      patch.roleOverrides = overrides;
      patch.schema = d.schema.map((f) => (Object.hasOwn(a.fieldRoles!, f.name) ? { ...f, role: a.fieldRoles![f.name] ?? null } : f));
      if (!a.mapping && !d.mappingEdited && d.kind === "table") {
        const m = mappingFromSchema(patch.schema);
        if (JSON.stringify(m) !== JSON.stringify(d.mapping)) {
          patch.mapping = m;
          requeue = true;
        }
      }
      if (Object.values(a.fieldRoles).includes("category") || Object.values(d.roleOverrides ?? {}).includes("category")) requeue = true;
    }
    if (a.mapping) {
      const m: Mapping = a.mapping;
      for (const f of [m.idField, m.titleField, m.dateField, ...m.textFields]) if (f && names.size && !names.has(f)) badRequest(`لا يوجد حقل باسم «${f}».`);
      if (JSON.stringify(m) !== JSON.stringify(d.mapping)) {
        patch.mapping = m;
        patch.mappingEdited = true;
        requeue = true;
      }
    }
    if (a.embed !== undefined && a.embed !== d.embed) {
      patch.embed = a.embed;
      requeue = true;
    }
    await ctx.db.patch(a.id, patch);
    if (requeue) await ctx.scheduler.runAfter(0, internal.datasets.requeue, { datasetId: a.id, cursor: null });
    return null;
  },
});

/** Re-queue every live record of a dataset (mapping, embed or role change), in pages. */
export const requeue = internalMutation({
  args: { datasetId: v.id("datasets"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { datasetId, cursor }) => {
    const page = await ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId)).paginate({ numItems: 200, cursor });
    for (const r of page.page) {
      if (r.removedAt || (r.status === "error" && r.storageId === null && r.stage === "fetch")) continue;
      await patchRecord(ctx, r._id, { status: "pending", indexedHash: null, stage: null, attempts: 0 });
      await enqueueProcess(ctx, r._id);
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.datasets.requeue, { datasetId, cursor: page.continueCursor });
  },
});

/** Live records of a dataset, filtered and sorted (CONTRACT `Where`). */
export async function queryRecords(
  ctx: Pick<QueryCtx, "db">,
  a: { id: Id<"datasets">; where?: Where | null; sort?: { field: string; dir: "asc" | "desc" } | null; limit?: number | null; cursor?: string | null },
) {
  const d = await ctx.db.get(a.id);
  if (!d) notFound("مجموعة البيانات غير موجودة.");
  const limit = Math.min(Math.max(Math.floor(a.limit ?? 50), 1), 200);
  const offset = a.cursor ? Number.parseInt(a.cursor, 10) || 0 : 0;
  const where = { ...(a.where ?? {}) } as Where;
  let labelIds: Set<string> | null = null;
  if (where.labelId !== undefined) {
    const raw = where.labelId as unknown;
    const ids = (typeof raw === "object" && raw && "value" in (raw as object) ? (raw as { value: unknown }).value : raw) as string | string[];
    labelIds = new Set<string>();
    for (const lid of Array.isArray(ids) ? ids : [ids]) {
      const lab = ctx.db.normalizeId("labels", String(lid));
      if (!lab) continue;
      for (const rl of await ctx.db.query("recordLabels").withIndex("by_dataset", (q) => q.eq("datasetId", a.id).eq("labelId", lab)).collect()) if (rl.status !== "rejected") labelIds.add(rl.recordId);
    }
    delete where.labelId;
  }
  let rows: Doc<"records">[] = [];
  const order = a.sort ? "asc" : "desc";
  for await (const r of ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", a.id)).order(order)) {
    if (r.removedAt) continue;
    if (labelIds && !labelIds.has(r._id)) continue;
    rows.push(r);
  }
  rows = applyWhere(rows, where);
  if (a.sort) {
    const { field, dir } = a.sort;
    const val = (r: Doc<"records">): unknown => (field === "title" || field === "date" || field === "status" || field === "updatedAt" || field === "createdAt" ? (r as Record<string, unknown>)[field] : r.fields[field]);
    rows.sort((x, y) => {
      const p = val(x);
      const q = val(y);
      if (p === q) return 0;
      if (p === null || p === undefined) return 1;
      if (q === null || q === undefined) return -1;
      const c = typeof p === "number" && typeof q === "number" ? p - q : String(p).localeCompare(String(q), "ar", { numeric: true });
      return dir === "desc" ? -c : c;
    });
  }
  const page = rows.slice(offset, offset + limit);
  const items = [];
  for (const r of page) items.push(await recordSummary(ctx, r));
  return { items, nextCursor: offset + limit < rows.length ? String(offset + limit) : null, total: rows.length };
}

export const records = query({
  args: {
    id: v.id("datasets"),
    where: v.optional(v.union(v.record(v.string(), v.any()), v.null())),
    sort: v.optional(v.union(v.object({ field: v.string(), dir: v.union(v.literal("asc"), v.literal("desc")) }), v.null())),
    limit: v.optional(v.union(v.number(), v.null())),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: (ctx, a) => queryRecords(ctx, a as Parameters<typeof queryRecords>[1]),
});
