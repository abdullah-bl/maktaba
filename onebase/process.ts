// Processing (CONTRACT §2): one queued action per record. Parse files with the worker → build
// `text` (mapping.textFields or the parsed body) → chunk → embed with each enabled model (when
// dataset.embed) → classify against label embeddings → entities from category fields → semantic
// links to the nearest other records. Idempotent: a record whose contentHash was already indexed
// is skipped. A worker that is down defers the record with backoff.
import { onCompleteArgs } from "onebase/components/work-queue";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { normalize } from "./lib/arabic";
import { titleFromFilename } from "./lib/connectors/files";
import { enqueueProcess, meanVector, patchRecord, purgeDerived } from "./lib/db";
import { isEmbeddingModel, MODEL_FIELDS, MODELS } from "./lib/env";
import { chunkText, dateOf, MAX_TEXT, projectText, type TextChunk, titleOf } from "./lib/infer";
import type { ParseResult, Settings } from "./lib/types";
import { workerEmbed, WorkerError, workerParse } from "./lib/workerClient";
import { classifyVector, ensureLabelVectors } from "./labels";

const MAX_ATTEMPTS = 6;
const CHUNK_BATCH = 200;
const VECTOR_BATCH = 32;

export const job = internalQuery({
  args: { recordId: v.id("records") },
  handler: async (ctx, { recordId }) => {
    const record = await ctx.db.get(recordId);
    if (!record) return null;
    const dataset = await ctx.db.get(record.datasetId);
    if (!dataset) return null;
    return { record, dataset };
  },
});

export const setStage = internalMutation({
  args: { recordId: v.id("records"), stage: v.string() },
  handler: async (ctx, { recordId, stage }) => {
    await patchRecord(ctx, recordId, { status: "processing", stage });
  },
});

/** Replace the record's chunks and body; set text, title and parsed metadata. */
export const writeText = internalMutation({
  args: {
    recordId: v.id("records"),
    text: v.string(),
    title: v.string(),
    date: v.union(v.number(), v.null()),
    markdown: v.union(v.string(), v.null()),
    fields: v.optional(v.record(v.string(), v.any())),
    pageCount: v.union(v.number(), v.null()),
    language: v.union(v.literal("ar"), v.literal("en"), v.literal("mixed"), v.null()),
    chunkCount: v.number(),
  },
  handler: async (ctx, a) => {
    await purgeDerived(ctx, a.recordId, { labels: false });
    if (a.markdown !== null) await ctx.db.insert("bodies", { recordId: a.recordId, markdown: a.markdown });
    await patchRecord(ctx, a.recordId, {
      text: a.text,
      title: a.title,
      date: a.date,
      pageCount: a.pageCount,
      language: a.language,
      chunkCount: a.chunkCount,
      embedded: false,
      ...(a.fields ? { fields: a.fields } : {}),
    });
  },
});

export const insertChunks = internalMutation({
  args: { recordId: v.id("records"), datasetId: v.id("datasets"), chunks: v.any() },
  handler: async (ctx, { recordId, datasetId, chunks }) => {
    for (const c of chunks as TextChunk[]) {
      await ctx.db.insert("chunks", {
        recordId,
        datasetId,
        ordinal: c.ordinal,
        text: c.text,
        norm: normalize(`${c.sectionPath ?? ""} ${c.text}`),
        page: c.page ?? undefined,
        sectionPath: c.sectionPath ?? undefined,
        kind: c.kind,
        tokens: c.tokens,
      });
    }
  },
});

export const chunkTexts = internalQuery({
  args: { recordId: v.id("records") },
  handler: async (ctx, { recordId }) =>
    (await ctx.db.query("chunks").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()).map((c) => ({ id: c._id, text: c.text, sectionPath: c.sectionPath ?? null })),
});

export const setVectors = internalMutation({
  args: { field: v.string(), rows: v.array(v.object({ id: v.id("chunks"), vector: v.array(v.float64()) })) },
  handler: async (ctx, { field, rows }) => {
    for (const r of rows) await ctx.db.patch(r.id, { [field]: r.vector } as Partial<Doc<"chunks">>);
  },
});

/** Entities from the dataset's category fields (no LLM): one entity per (field, value). */
export const setEntities = internalMutation({
  args: { recordId: v.id("records") },
  handler: async (ctx, { recordId }) => {
    const r = await ctx.db.get(recordId);
    if (!r) return 0;
    const d = await ctx.db.get(r.datasetId);
    if (!d) return 0;
    for (const e of await ctx.db.query("recordEntities").withIndex("by_record", (q) => q.eq("recordId", recordId)).collect()) await ctx.db.delete(e._id);
    let n = 0;
    for (const f of d.schema) {
      if (f.role !== "category") continue;
      const raw = r.fields[f.name];
      const values = Array.isArray(raw) ? raw : [raw];
      for (const val of values) {
        if (val === null || val === undefined || typeof val === "object") continue;
        const name = String(val).trim();
        if (!name || name.length > 80) continue;
        const normName = normalize(name);
        if (!normName) continue;
        let ent = await ctx.db.query("entities").withIndex("by_normName", (q) => q.eq("normName", normName).eq("type", f.name)).first();
        const entityId = ent?._id ?? (await ctx.db.insert("entities", { name, normName, type: f.name }));
        await ctx.db.insert("recordEntities", { recordId, datasetId: r.datasetId, entityId, weight: 1 });
        n++;
      }
    }
    return n;
  },
});

/** Chunks → their records, for neighbour search. */
export const chunkOwners = internalQuery({
  args: { ids: v.array(v.id("chunks")) },
  handler: async (ctx, { ids }) => {
    const out: { chunkId: Id<"chunks">; recordId: Id<"records">; datasetId: Id<"datasets"> }[] = [];
    for (const id of ids) {
      const c = await ctx.db.get(id);
      if (c) out.push({ chunkId: id, recordId: c.recordId, datasetId: c.datasetId });
    }
    return out;
  },
});

export const setSemanticLinks = internalMutation({
  args: { recordId: v.id("records"), datasetId: v.id("datasets"), links: v.array(v.object({ toId: v.id("records"), toDatasetId: v.id("datasets"), score: v.number() })) },
  handler: async (ctx, { recordId, datasetId, links }) => {
    for (const l of await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", recordId).eq("kind", "semantic")).collect()) await ctx.db.delete(l._id);
    const now = Date.now();
    for (const l of links) {
      if (!(await ctx.db.get(l.toId))) continue;
      // keep one semantic link per pair: drop the reverse one if it exists
      const rev = await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", l.toId).eq("kind", "semantic")).filter((q) => q.eq(q.field("toId"), recordId)).first();
      if (rev) await ctx.db.delete(rev._id);
      await ctx.db.insert("links", { fromId: recordId, toId: l.toId, kind: "semantic", score: Math.round(l.score * 1000) / 1000, why: `تشابه دلالي ${Math.round(l.score * 100)}٪`, createdAt: now, fromDatasetId: datasetId, toDatasetId: l.toDatasetId });
    }
  },
});

export const finish = internalMutation({
  args: { recordId: v.id("records"), contentHash: v.string(), embedded: v.boolean(), warnings: v.array(v.string()) },
  handler: async (ctx, { recordId, contentHash, embedded, warnings }) => {
    const r = await ctx.db.get(recordId);
    if (!r) return;
    // changed again while we worked: the newer version is already queued
    if (r.contentHash !== contentHash) return;
    const res = await patchRecord(ctx, recordId, {
      status: "ready",
      stage: null,
      error: warnings.length ? warnings.join("، ") : null,
      embedded,
      indexedAt: Date.now(),
      indexedHash: contentHash,
      attempts: 0,
    });
    if (res?.dataset && res.dataset.pendingCount === 0) await ctx.scheduler.runAfter(1500, internal.links.recomputeDataset, { datasetId: r.datasetId });
  },
});

export const fail = internalMutation({
  args: { recordId: v.id("records"), message: v.string() },
  handler: async (ctx, { recordId, message }) => {
    const res = await patchRecord(ctx, recordId, { status: "error", stage: null, error: message.slice(0, 500), updatedAt: Date.now() });
    if (res?.dataset && res.dataset.pendingCount === 0) await ctx.scheduler.runAfter(1500, internal.links.recomputeDataset, { datasetId: res.after.datasetId });
  },
});

export const skip = internalMutation({
  args: { recordId: v.id("records"), reason: v.string() },
  handler: async (ctx, { recordId, reason }) => {
    await patchRecord(ctx, recordId, { status: "skipped", stage: null, error: reason });
  },
});

/** Worker down or busy: try again later with backoff, up to MAX_ATTEMPTS. */
export const defer = internalMutation({
  args: { recordId: v.id("records"), reason: v.string() },
  handler: async (ctx, { recordId, reason }) => {
    const r = await ctx.db.get(recordId);
    if (!r) return;
    const attempts = (r.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await patchRecord(ctx, recordId, { status: "error", stage: null, error: `تعذّر الوصول إلى خدمة النماذج بعد ${attempts} محاولات (${reason}).`, attempts });
      return;
    }
    const delayMs = Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000);
    await patchRecord(ctx, recordId, { status: "pending", stage: "waiting_worker", attempts, error: null });
    await enqueueProcess(ctx, recordId, delayMs);
  },
});

export const settled = internalMutation({
  args: onCompleteArgs(v.object({ recordId: v.id("records") })),
  handler: async (ctx, { context, result }) => {
    if (result.kind !== "failed") return;
    const r = await ctx.db.get(context.recordId);
    if (r && (r.status === "processing" || r.status === "pending")) await patchRecord(ctx, r._id, { status: "error", stage: null, error: `توقفت المعالجة بخطأ غير متوقع: ${String(result.error).slice(0, 300)}` });
  },
});

/* ----------------------------------------------------------------- the action */

const ARABIC_ERRORS: Record<string, string> = {
  unsupported_type: "صيغة الملف غير مدعومة.",
  too_large: "الملف أكبر من الحد الذي تقبله خدمة التحليل.",
  parse_failed: "تعذّر تحليل الملف.",
  invalid_request: "رفضت خدمة التحليل الملف.",
  unauthorized: "رمز خدمة النماذج (WORKER_TOKEN) لا يطابق إعداد الخادم.",
};

class Deferred extends Error {}

function lang(x: string | null | undefined): "ar" | "en" | "mixed" | null {
  return x === "ar" || x === "en" || x === "mixed" ? x : null;
}

export const run = internalAction({
  args: { recordId: v.id("records") },
  expectedMs: 2 * 60_000,
  handler: async (ctx, { recordId }): Promise<void> => {
    const j = await ctx.runQuery(internal.process.job, { recordId });
    if (!j) return;
    const { record: r, dataset: d } = j;
    if (r.removedAt) return;
    if (r.status === "ready" && r.indexedHash === r.contentHash) return;
    if (r.storageId === null && d.kind === "documents") return; // the file is still being stored
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    try {
      // 1. text and chunks
      let chunks: TextChunk[];
      let text: string;
      let title = r.title;
      let markdown: string | null = null;
      let fields: Record<string, unknown> | undefined;
      let pageCount: number | null = r.pageCount;
      let language = r.language;
      const warnings: string[] = [];
      if (r.storageId) {
        await ctx.runMutation(internal.process.setStage, { recordId, stage: "parse" });
        const blob = await ctx.storage.get(r.storageId);
        if (!blob) throw new WorkerError("invalid_request", "الملف الأصلي غير موجود في التخزين.");
        let parsed: ParseResult;
        try {
          parsed = await workerParse(
            { bytes: new Uint8Array(await blob.arrayBuffer()), filename: r.filename ?? "file", contentType: r.mimeType || blob.type || "application/octet-stream" },
            { ocr: "auto", langHint: null },
            { maxMs: 30 * 60_000 },
          );
        } catch (e) {
          if (e instanceof WorkerError && e.retryable) throw new Deferred(e.message);
          throw e;
        }
        chunks = (parsed.chunks ?? []).filter((c) => c.text?.trim()).map((c, i) => ({ ordinal: i, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null, kind: c.kind || "text", tokens: c.tokens ?? Math.ceil(c.text.length / 4) }));
        markdown = parsed.markdown ?? chunks.map((c) => c.text).join("\n\n");
        text = markdown.slice(0, MAX_TEXT);
        pageCount = parsed.pageCount ?? null;
        language = lang(parsed.language);
        if (parsed.title && r.filename && r.title === titleFromFilename(r.filename)) title = parsed.title.slice(0, 300);
        fields = { ...r.fields, title, pageCount, language };
        warnings.push(...(parsed.warnings ?? []).filter((w) => w.startsWith("ocr_low") || w.startsWith("truncated")));
        if (!chunks.length) {
          await ctx.runMutation(internal.process.writeText, { recordId, text: "", title, date: r.date, markdown, fields, pageCount, language, chunkCount: 0 });
          await ctx.runMutation(internal.process.fail, { recordId, message: parsed.warnings?.some((w) => w.startsWith("ocr_")) ? "لم يُستخرج نص من الملف بعد التعرف الضوئي." : "لم يُستخرج من الملف أي نص." });
          return;
        }
      } else {
        await ctx.runMutation(internal.process.setStage, { recordId, stage: "chunk" });
        text = projectText(r.fields, d.mapping, d.schema);
        title = titleOf(r.fields, d.mapping, `${d.name} ${r.externalId}`);
        chunks = chunkText(text);
        if (!chunks.length) {
          await ctx.runMutation(internal.process.writeText, { recordId, text: "", title, date: dateOf(r.fields, d.mapping), markdown: null, pageCount, language, chunkCount: 0 });
          await ctx.runMutation(internal.process.skip, { recordId, reason: "لا نص في هذا السجل." });
          return;
        }
        language = lang(detect(text));
      }
      await ctx.runMutation(internal.process.writeText, { recordId, text, title, date: d.kind === "table" ? dateOf(r.fields, d.mapping) : r.date, markdown, fields, pageCount, language, chunkCount: chunks.length });
      for (let i = 0; i < chunks.length; i += CHUNK_BATCH) await ctx.runMutation(internal.process.insertChunks, { recordId, datasetId: d._id, chunks: chunks.slice(i, i + CHUNK_BATCH) });

      // 2. embeddings
      let centroid: number[] | null = null;
      let centroidModel: string | null = null;
      const done: string[] = [];
      if (d.embed) {
        await ctx.runMutation(internal.process.setStage, { recordId, stage: "embed" });
        const rows = await ctx.runQuery(internal.process.chunkTexts, { recordId });
        for (const model of settings.embeddingModels.filter(isEmbeddingModel)) {
          try {
            const texts = rows.map((c) => (c.sectionPath ? `${c.sectionPath}\n${c.text}` : c.text));
            const { vectors } = await workerEmbed(model, texts, "document", MODELS[model], { timeoutMs: 10 * 60_000 });
            const field = MODEL_FIELDS[model].field;
            for (let i = 0; i < rows.length; i += VECTOR_BATCH) {
              await ctx.runMutation(internal.process.setVectors, { field, rows: rows.slice(i, i + VECTOR_BATCH).map((c, k) => ({ id: c.id, vector: vectors[i + k]! })) });
            }
            done.push(model);
            if (!centroid) {
              centroid = meanVector(vectors);
              centroidModel = model;
            }
          } catch (e) {
            if (e instanceof WorkerError && e.retryable) throw new Deferred(e.message);
            warnings.push(`model_unavailable:${model}`);
          }
        }
      }

      // 3. classification, entities, semantic links (best effort)
      await ctx.runMutation(internal.process.setStage, { recordId, stage: "link" });
      await ctx.runMutation(internal.process.setEntities, { recordId });
      if (centroid && centroidModel) {
        try {
          const labels = await ensureLabelVectors(ctx, centroidModel);
          const suggestions = classifyVector(centroid, centroidModel, labels, settings.labelThreshold);
          await ctx.runMutation(internal.labels.setSuggestions, { items: [{ recordId, datasetId: d._id, suggestions }] });
        } catch {
          warnings.push("classification_skipped");
        }
        await semanticLinks(ctx, r, centroid, centroidModel, settings.semanticLinkThreshold).catch(() => warnings.push("links_skipped"));
      }
      await ctx.runMutation(internal.process.finish, { recordId, contentHash: r.contentHash, embedded: done.length > 0, warnings });
    } catch (e) {
      if (e instanceof Deferred) return await ctx.runMutation(internal.process.defer, { recordId, reason: e.message });
      const code = e instanceof WorkerError ? e.code : "internal";
      const detail = e instanceof Error ? e.message : String(e);
      await ctx.runMutation(internal.process.fail, { recordId, message: ARABIC_ERRORS[code] ? `${ARABIC_ERRORS[code]} (${detail})` : `تعذّرت المعالجة: ${detail}` });
    }
  },
});

function detect(text: string): "ar" | "en" | "mixed" {
  const ar = (text.match(/\p{Script=Arabic}/gu) ?? []).length;
  const la = (text.match(/[A-Za-z]/g) ?? []).length;
  const share = ar / Math.max(1, ar + la);
  return share >= 0.9 ? "ar" : share <= 0.1 ? "en" : "mixed";
}

/** Top 5 other records closest to this record's centroid, above the threshold. */
async function semanticLinks(ctx: ActionCtx, r: Doc<"records">, centroid: number[], model: string, threshold: number): Promise<void> {
  if (!isEmbeddingModel(model)) return;
  const res = (await ctx.vectorSearch("chunks", MODEL_FIELDS[model].index as never, { vector: centroid, limit: 96 } as never)) as { _id: Id<"chunks">; _score: number }[];
  const owners = await ctx.runQuery(internal.process.chunkOwners, { ids: res.map((x) => x._id) });
  const byChunk = new Map(owners.map((o) => [o.chunkId as string, o]));
  const best = new Map<string, { toId: Id<"records">; toDatasetId: Id<"datasets">; score: number }>();
  for (const x of res) {
    const o = byChunk.get(x._id);
    if (!o || o.recordId === r._id || x._score < threshold) continue;
    const cur = best.get(o.recordId);
    if (!cur || x._score > cur.score) best.set(o.recordId, { toId: o.recordId, toDatasetId: o.datasetId, score: x._score });
  }
  const links = [...best.values()].sort((a, b) => b.score - a.score).slice(0, 5);
  await ctx.runMutation(internal.process.setSemanticLinks, { recordId: r._id, datasetId: r.datasetId, links });
}
