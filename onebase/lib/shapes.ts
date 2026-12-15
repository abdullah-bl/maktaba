// Table rows -> the contract's shapes (CONTRACT §2). Used by functions, the agent and MCP.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { DocDetail, DocSummary } from "./types";

type Ctx = Pick<QueryCtx, "db" | "storage">;

export async function linksOf(ctx: Pick<QueryCtx, "db">, docId: Id<"documents">): Promise<Doc<"links">[]> {
  const from = await ctx.db.query("links").withIndex("by_from", (q) => q.eq("fromId", docId)).collect();
  const to = await ctx.db.query("links").withIndex("by_to", (q) => q.eq("toId", docId)).collect();
  return [...from, ...to];
}

export async function docSummary(ctx: Pick<QueryCtx, "db">, d: Doc<"documents">): Promise<DocSummary> {
  return {
    id: d._id,
    title: d.title,
    status: d.status,
    sourceKind: d.sourceKind,
    kind: d.kind,
    language: d.language ?? null,
    pageCount: d.pageCount ?? null,
    wordCount: d.wordCount ?? null,
    chunkCount: d.chunkCount,
    linkCount: (await linksOf(ctx, d._id)).length,
    collectionId: d.collectionId ?? null,
    collectionName: d.collectionName ?? null,
    summary: d.summary ?? null,
    filename: d.filename ?? null,
    url: d.url ?? null,
    ownerName: d.ownerName,
    error: d.error ?? null,
    duplicateOf: d.duplicateOf ?? null,
    enrichStatus: d.enrichStatus,
    linkStatus: d.linkStatus,
    folderState: d.folderState ?? null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    indexedAt: d.indexedAt ?? null,
  };
}

export async function docDetail(ctx: Ctx, d: Doc<"documents">, canSeeDoc: (d: Doc<"documents">) => boolean): Promise<DocDetail> {
  const sections = await ctx.db.query("sections").withIndex("by_doc", (q) => q.eq("docId", d._id)).collect();
  const body = await ctx.db.query("bodies").withIndex("by_doc", (q) => q.eq("docId", d._id)).first();
  const figures = [];
  for (const f of body?.figures ?? []) {
    const url = f.storageId ? await ctx.storage.getUrl(f.storageId) : null;
    if (url) figures.push({ index: f.index, page: f.page ?? null, caption: f.caption ?? null, url });
  }
  const links = [];
  for (const l of (await linksOf(ctx, d._id)).sort((a, b) => b.score - a.score)) {
    const otherId = l.fromId === d._id ? l.toId : l.fromId;
    const other = await ctx.db.get(otherId);
    if (!other || !canSeeDoc(other)) continue;
    links.push({ docId: otherId, title: other.title, kind: l.kind, score: l.score, why: l.why ?? l.note ?? null });
    if (links.length === 8) break;
  }
  return {
    ...(await docSummary(ctx, d)),
    keyPoints: d.keyPoints,
    keywords: d.keywords,
    questions: d.questions,
    authors: d.authors,
    tags: d.tags,
    visibility: d.visibility,
    folderPath: d.folderPath ?? null,
    warnings: d.warnings,
    sections: sections.map((s) => ({ ordinal: s.ordinal, level: s.level, title: s.title, pageFrom: s.pageFrom ?? null, pageTo: s.pageTo ?? null })),
    figures,
    tables: (body?.tables ?? []).map((t) => ({ index: t.index, page: t.page ?? null, caption: t.caption ?? null })),
    cardUrl: d.cardStorageId ? await ctx.storage.getUrl(d.cardStorageId) : null,
    downloadUrl: d.storageId ? await ctx.storage.getUrl(d.storageId) : null,
    bodyUrl: null,
    links,
  };
}

/** File extension -> document kind (CONTRACT §1 `kind`). */
export function kindOf(filename: string, mimeType = ""): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const byExt: Record<string, string> = {
    pdf: "pdf", docx: "docx", doc: "docx", pptx: "pptx", xlsx: "xlsx", xls: "xlsx", csv: "csv",
    html: "html", htm: "html", md: "md", markdown: "md", txt: "txt",
    png: "image", jpg: "image", jpeg: "image", tif: "image", tiff: "image", webp: "image", bmp: "image",
  };
  if (byExt[ext]) return byExt[ext]!;
  if (mimeType.includes("pdf")) return "pdf";
  if (mimeType.includes("html")) return "html";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("text/")) return "txt";
  return "other";
}

export const SUPPORTED_KINDS = new Set(["pdf", "docx", "pptx", "xlsx", "csv", "html", "md", "txt", "image"]);
