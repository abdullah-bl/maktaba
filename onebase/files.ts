// Files and text records for upload sources (CONTRACT §3 Files), shared with MCP add_record.
import { v } from "onebase/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { documentFields, titleFromFilename } from "./lib/connectors/files";
import { hashString, plainRow, stableStringify } from "./lib/connectors/common";
import { enqueueProcess, insertRecord, patchRecord } from "./lib/db";
import { badRequest, notFound } from "./lib/types";
import { createSource } from "./sources";
import { insertDataset } from "./sync";

export const AGENT_SOURCE_NAME = "ملاحظات الوكلاء";

async function uploadSource(ctx: MutationCtx, sourceId: Id<"sources">) {
  const s = await ctx.db.get(sourceId);
  if (!s) notFound("المصدر غير موجود.");
  if (s.kind !== "upload") badRequest("الإضافة المباشرة متاحة لمصادر الرفع فقط.");
  return s;
}

async function datasetFor(ctx: MutationCtx, sourceId: Id<"sources">, key: "files" | "notes"): Promise<Id<"datasets">> {
  const found = await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", sourceId).eq("key", key)).first();
  if (found) return found._id;
  if (key === "files") return await insertDataset(ctx, { sourceId, key, name: "الملفات", kind: "documents" });
  return await insertDataset(ctx, {
    sourceId,
    key,
    name: "الملاحظات",
    kind: "table",
    roleOverrides: { title: "title", text: "text" },
    mapping: { idField: null, titleField: "title", textFields: ["text"], dateField: null },
  });
}

export const generateUploadUrl = mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() });

export const add = mutation({
  args: { sourceId: v.id("sources"), storageId: v.id("_storage"), filename: v.string(), mimeType: v.string() },
  handler: async (ctx, a) => {
    await uploadSource(ctx, a.sourceId);
    const filename = a.filename.trim() || "file";
    const datasetId = await datasetFor(ctx, a.sourceId, "files");
    const now = Date.now();
    const title = titleFromFilename(filename);
    const recordId = await insertRecord(ctx, {
      datasetId,
      sourceId: a.sourceId,
      externalId: a.storageId,
      contentHash: a.storageId,
      title,
      fields: documentFields({ title, filename, mimeType: a.mimeType || null }),
      text: "",
      date: now,
      status: "pending",
      stage: null,
      error: null,
      chunkCount: 0,
      storageId: a.storageId,
      mimeType: a.mimeType || null,
      filename,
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
    await enqueueProcess(ctx, recordId);
    return { recordId };
  },
});

export async function addTextTo(ctx: MutationCtx, a: { sourceId: Id<"sources">; title: string; text: string; fields?: Record<string, unknown> | null }): Promise<{ recordId: Id<"records"> }> {
  await uploadSource(ctx, a.sourceId);
  const title = a.title.trim();
  const text = a.text.trim();
  if (!title) badRequest("اكتب عنواناً.");
  if (!text) badRequest("النص فارغ.");
  if (text.length > 200_000) badRequest("النص أطول من 200 ألف حرف.");
  const datasetId = await datasetFor(ctx, a.sourceId, "notes");
  const now = Date.now();
  const fields = plainRow({ ...(a.fields ?? {}), title, text, createdAt: new Date(now).toISOString() });
  const contentHash = hashString(stableStringify({ title, text, fields: a.fields ?? {} }));
  const externalId = `note:${contentHash}`;
  const existing = await ctx.db.query("records").withIndex("by_dataset_external", (q) => q.eq("datasetId", datasetId).eq("externalId", externalId)).first();
  if (existing) {
    if (existing.removedAt) {
      await patchRecord(ctx, existing._id, { removedAt: null, status: "pending", indexedHash: null });
      await enqueueProcess(ctx, existing._id);
    }
    return { recordId: existing._id };
  }
  const recordId = await insertRecord(ctx, {
    datasetId,
    sourceId: a.sourceId,
    externalId,
    contentHash,
    title: title.slice(0, 300),
    fields,
    text: "",
    date: now,
    status: "pending",
    stage: null,
    error: null,
    chunkCount: 0,
    storageId: null,
    mimeType: null,
    filename: null,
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
  await enqueueProcess(ctx, recordId);
  return { recordId };
}

export const addText = mutation({
  args: { sourceId: v.id("sources"), title: v.string(), text: v.string(), fields: v.optional(v.union(v.record(v.string(), v.any()), v.null())) },
  handler: (ctx, a) => addTextTo(ctx, a),
});

/** MCP add_record: into the given upload source, or into «ملاحظات الوكلاء» (created on first use). */
export const addAgentRecord = internalMutation({
  args: { sourceId: v.optional(v.union(v.id("sources"), v.null())), title: v.string(), text: v.string(), fields: v.optional(v.union(v.record(v.string(), v.any()), v.null())) },
  handler: async (ctx, a) => {
    let sourceId = a.sourceId ?? null;
    if (!sourceId) {
      const found = (await ctx.db.query("sources").withIndex("by_name", (q) => q.eq("name", AGENT_SOURCE_NAME)).collect()).find((s) => s.kind === "upload");
      sourceId = found?._id ?? (await createSource(ctx, { name: AGENT_SOURCE_NAME, kind: "upload", config: {} }, { sync: false }));
    }
    const res = await addTextTo(ctx, { sourceId, title: a.title, text: a.text, fields: a.fields });
    return { ...res, sourceId };
  },
});
