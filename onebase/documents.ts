// Documents: listing, reading, adding (upload / note / URL), editing. Processing lives in ingest.ts.
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { canSee, editableDoc, requireUser, type User, unauthenticated, visibleDoc } from "./lib/access";
import { normalize } from "./lib/arabic";
import { docDetail, docSummary, kindOf, SUPPORTED_KINDS } from "./lib/shapes";
import { badRequest, notFound } from "./lib/types";
import { loadSettings } from "./settings";

const MAX_UPLOAD = 256 * 1024 * 1024;
const MAX_URL_BYTES = 25 * 1024 * 1024;

/* ------------------------------------------------------------------- reads */

const listArgs = {
  collectionId: v.optional(v.union(v.id("collections"), v.null())),
  status: v.optional(v.string()),
  q: v.optional(v.string()),
  tag: v.optional(v.string()),
  limit: v.optional(v.number()),
  cursor: v.optional(v.union(v.string(), v.null())),
};
type ListArgs = { collectionId?: Id<"collections"> | null; status?: string; q?: string; tag?: string; limit?: number; cursor?: string | null };

export async function listFor(ctx: Pick<QueryCtx, "db">, user: User, a: ListArgs) {
  const q = a.q ? normalize(a.q) : "";
  const rows = (await ctx.db.query("documents").withIndex("by_createdAt").order("desc").collect()).filter(
    (d) =>
      canSee(d, user) &&
      (!a.collectionId || d.collectionId === a.collectionId) &&
      (!a.status || d.status === a.status) &&
      (!a.tag || d.tags.includes(a.tag)) &&
      (!q || normalize(`${d.title} ${d.filename ?? ""} ${d.keywords.join(" ")}`).includes(q)),
  );
  const start = a.cursor ? Number(a.cursor) || 0 : 0;
  const limit = Math.min(Math.max(a.limit ?? 50, 1), 200);
  const items = [];
  for (const d of rows.slice(start, start + limit)) items.push(await docSummary(ctx, d));
  return { items, nextCursor: start + limit < rows.length ? String(start + limit) : null };
}

export const list = query({
  args: listArgs,
  handler: async (ctx, a) => listFor(ctx, await requireUser(ctx), a),
});

export const get = query({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const doc = await visibleDoc(ctx, user, id);
    return docDetail(ctx, doc, (d) => canSee(d, user));
  },
});

const readArgs = { id: v.id("documents"), sectionOrdinal: v.optional(v.number()), offset: v.optional(v.number()), limit: v.optional(v.number()) };

export async function readFor(ctx: Pick<QueryCtx, "db">, user: User, a: { id: Id<"documents">; sectionOrdinal?: number; offset?: number; limit?: number }) {
  const doc = await visibleDoc(ctx, user, a.id);
  const sections = (await ctx.db.query("sections").withIndex("by_doc", (q) => q.eq("docId", doc._id)).collect()).map((s) => ({
    ordinal: s.ordinal, level: s.level, title: s.title, pageFrom: s.pageFrom ?? null, pageTo: s.pageTo ?? null,
  }));
  const all = await ctx.db.query("chunks").withIndex("by_doc", (q) => q.eq("docId", doc._id)).collect();
  let offset = Math.max(a.offset ?? 0, 0);
  if (a.sectionOrdinal !== undefined) {
    const i = all.findIndex((c) => (c.sectionOrdinal ?? -1) >= a.sectionOrdinal!);
    if (i >= 0) offset = i;
  }
  const limit = Math.min(Math.max(a.limit ?? 40, 1), 200);
  const slice = all.slice(offset, offset + limit);
  const more = offset + limit < all.length;
  return {
    doc,
    sections,
    rows: slice,
    chunks: slice.map((c) => ({ ordinal: c.ordinal, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null, kind: c.kind })),
    nextOffset: more ? offset + limit : null,
    truncated: more,
  };
}

export const read = query({
  args: readArgs,
  handler: async (ctx, a) => {
    const { sections, chunks, nextOffset, truncated } = await readFor(ctx, await requireUser(ctx), a);
    return { sections, chunks, nextOffset, truncated };
  },
});

/** The whole document as Markdown (reader export, agent). */
export const body = query({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const doc = await visibleDoc(ctx, user, id);
    const b = await ctx.db.query("bodies").withIndex("by_doc", (q) => q.eq("docId", doc._id)).first();
    return { title: doc.title, markdown: b?.markdown ?? "" };
  },
});

/* ------------------------------------------------------------------ adding */

type NewDoc = {
  title: string;
  sourceKind: Doc<"documents">["sourceKind"];
  kind: string;
  filename?: string;
  mimeType?: string;
  url?: string;
  sha256?: string;
  storageId?: Id<"_storage">;
  collectionId?: Id<"collections"> | null;
  folderPath?: string;
  folderMtime?: number;
  folderSize?: number;
  text?: string;
};

/** Insert a document and queue its processing. Shared by every way of adding one. */
export async function createDocument(ctx: MutationCtx, user: User, a: NewDoc): Promise<Id<"documents">> {
  const settings = await loadSettings(ctx);
  const collectionId = (a.collectionId === undefined ? settings.defaultCollectionId : a.collectionId) as Id<"collections"> | null;
  const collection = collectionId ? await ctx.db.get(collectionId) : null;
  if (collectionId && !collection) notFound("المجموعة غير موجودة.");
  const now = Date.now();
  const id = await ctx.db.insert("documents", {
    ownerId: user._id,
    ownerName: user.name ?? user.email ?? "",
    title: a.title.trim().slice(0, 300) || "بلا عنوان",
    sourceKind: a.sourceKind,
    filename: a.filename,
    mimeType: a.mimeType,
    kind: a.kind,
    chunkCount: 0,
    linkCount: 0,
    status: "queued",
    url: a.url,
    sha256: a.sha256,
    storageId: a.storageId,
    collectionId: collection?._id,
    collectionName: collection?.name,
    visibility: "shared",
    tags: [],
    keyPoints: [],
    keywords: [],
    questions: [],
    authors: [],
    folderPath: a.folderPath,
    folderMtime: a.folderMtime,
    folderSize: a.folderSize,
    folderState: a.folderPath ? "present" : undefined,
    enrichStatus: "pending",
    linkStatus: "pending",
    warnings: [],
    createdAt: now,
    updatedAt: now,
    openedCount: 0,
    attempts: 0,
    embedModels: [],
  });
  if (a.text !== undefined) await ctx.db.insert("bodies", { docId: id, markdown: a.text, figures: [], tables: [] });
  await enqueueIngest(ctx, id);
  return id;
}

export async function enqueueIngest(ctx: MutationCtx, docId: Id<"documents">, delayMs = 0): Promise<void> {
  const queueItemId = await ctx.components.ingest.enqueueAction({ fn: internal.ingest.process, args: { docId }, delayMs });
  await ctx.db.patch(docId, { queueItemId: String(queueItemId) });
}

/** The live, visible document with the same bytes, if any. */
async function duplicateOf(ctx: MutationCtx, user: User, sha256: string | null | undefined): Promise<Doc<"documents"> | null> {
  if (!sha256) return null;
  const same = await ctx.db.query("documents").withIndex("by_sha256", (q) => q.eq("sha256", sha256)).collect();
  return same.find((d) => canSee(d, user)) ?? null;
}

export const uploadUrl = mutation({
  args: { filename: v.string(), mimeType: v.optional(v.string()), sizeBytes: v.optional(v.number()) },
  handler: async (ctx, a) => {
    await requireUser(ctx);
    if (!a.filename.trim()) badRequest("اسم الملف مطلوب.");
    if ((a.sizeBytes ?? 0) > MAX_UPLOAD) badRequest("الملف أكبر من 256 ميغابايت.");
    if (!SUPPORTED_KINDS.has(kindOf(a.filename, a.mimeType))) badRequest("هذه الصيغة غير مدعومة. الصيغ المدعومة: PDF وWord وPowerPoint وExcel وHTML والنص والصور.");
    return { uploadUrl: await ctx.storage.generateUploadUrl(), storageId: null, expiresAt: Date.now() + 3_600_000 };
  },
});

export const addUploaded = mutation({
  args: { storageId: v.id("_storage"), filename: v.string(), title: v.optional(v.string()), collectionId: v.optional(v.union(v.id("collections"), v.null())) },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const meta = await ctx.storage.getMetadata(a.storageId);
    if (!meta) badRequest("لم يصل الملف المرفوع.");
    const dup = await duplicateOf(ctx, user, meta.sha256);
    if (dup) {
      await ctx.storage.delete(a.storageId);
      badRequest(`هذا الملف موجود في المكتبة باسم «${dup.title}».`);
    }
    const id = await createDocument(ctx, user, {
      title: a.title?.trim() || a.filename.replace(/\.[^.]+$/, ""),
      sourceKind: "file",
      kind: kindOf(a.filename, meta.contentType ?? ""),
      filename: a.filename,
      mimeType: meta.contentType ?? undefined,
      sha256: meta.sha256 ?? undefined,
      storageId: a.storageId,
      collectionId: a.collectionId,
    });
    return { id };
  },
});

export const addText = mutation({
  args: { title: v.optional(v.string()), text: v.string(), collectionId: v.optional(v.union(v.id("collections"), v.null())) },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    return { id: await addTextAs(ctx, user, a, "text") };
  },
});

export async function addTextAs(
  ctx: MutationCtx,
  user: User,
  a: { title?: string; text: string; collectionId?: Id<"collections"> | null },
  sourceKind: "text" | "mcp",
): Promise<Id<"documents">> {
  const text = a.text.trim();
  if (!text) badRequest("النص فارغ.");
  if (text.length > 2_000_000) badRequest("النص أطول من مليوني حرف.");
  const firstLine = text.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() ?? "";
  return createDocument(ctx, user, {
    title: a.title?.trim() || firstLine.slice(0, 80),
    sourceKind,
    kind: "md",
    filename: "note.md",
    mimeType: "text/markdown",
    collectionId: a.collectionId,
    text,
  });
}

/** True for loopback, private, link-local and similar addresses (SSRF guard for addUrl). */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h === "0.0.0.0" || h === "::" || h === "::1") return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80") || h.startsWith("::ffff:");
}

export const addUrl = action({
  args: { url: v.string(), collectionId: v.optional(v.union(v.id("collections"), v.null())) },
  handler: async (ctx, a): Promise<{ id: Id<"documents"> }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) unauthenticated();
    return fetchUrlAsDocument(ctx, userId as Id<"users">, a.url, a.collectionId, "url");
  },
});

export async function fetchUrlAsDocument(
  ctx: { runQuery: any; runMutation: any; storage: { store(b: Blob): Promise<Id<"_storage">> } },
  userId: Id<"users">,
  raw: string,
  collectionId: Id<"collections"> | null | undefined,
  sourceKind: "url" | "mcp",
): Promise<{ id: Id<"documents"> }> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    badRequest("الرابط غير صالح.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") badRequest("يُقبل رابط http أو https فقط.");
  const settings = await ctx.runQuery(internal.settings.load, {});
  if (!settings.allowPrivateUrls && isPrivateHost(url.hostname)) badRequest("جلب الروابط من الشبكة المحلية مغلق. يمكن لمالك المكتبة فتحه من الإعدادات.");
  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000), headers: { "User-Agent": "Maktaba/0.1 (local library)", Accept: "text/html,application/pdf,*/*;q=0.5" } });
  } catch {
    badRequest("تعذّر الوصول إلى الرابط.");
  }
  if (!settings.allowPrivateUrls && isPrivateHost(new URL(res.url || url.href).hostname)) badRequest("أعاد الرابط التوجيه إلى الشبكة المحلية.");
  if (!res.ok) badRequest(`أجاب الموقع بالرمز ${res.status}.`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_URL_BYTES) badRequest("الصفحة أكبر من 25 ميغابايت.");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_URL_BYTES) badRequest("الصفحة أكبر من 25 ميغابايت.");
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
  const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "");
  const kind = kindOf(last.includes(".") ? last : "", contentType) === "other" ? "html" : kindOf(last.includes(".") ? last : "", contentType);
  if (!SUPPORTED_KINDS.has(kind)) badRequest("صيغة هذا الرابط غير مدعومة.");
  const html = kind === "html" ? new TextDecoder().decode(bytes.slice(0, 200_000)) : "";
  const title = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1]?.trim() || last.replace(/[_-]+/g, " ").replace(/\.[^.]+$/, "") || url.hostname;
  const storageId = await ctx.storage.store(new Blob([bytes], { type: contentType || "application/octet-stream" }));
  const filename = kind === "html" ? `${(last || url.hostname).replace(/\.[^.]+$/, "")}.html` : last || `page.${kind}`;
  const id: Id<"documents"> = await ctx.runMutation(internal.documents.createFromFile, {
    userId, title, sourceKind, kind, filename, mimeType: contentType || undefined, url: url.href, storageId, collectionId,
  });
  return { id };
}

export const createFromFile = internalMutation({
  args: {
    userId: v.id("users"),
    title: v.string(),
    sourceKind: v.union(v.literal("file"), v.literal("folder"), v.literal("url"), v.literal("mcp")),
    kind: v.string(),
    filename: v.string(),
    mimeType: v.optional(v.string()),
    url: v.optional(v.string()),
    storageId: v.id("_storage"),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    folderPath: v.optional(v.string()),
    folderMtime: v.optional(v.number()),
    folderSize: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    const u = await ctx.db.get(a.userId);
    if (!u) notFound();
    const user = { ...u, role: u.role ?? "member" } as User;
    const meta = await ctx.storage.getMetadata(a.storageId);
    const dup = await duplicateOf(ctx, user, meta?.sha256);
    if (dup && a.sourceKind !== "folder") {
      await ctx.storage.delete(a.storageId);
      badRequest(`هذا المحتوى موجود في المكتبة باسم «${dup.title}».`);
    }
    if (a.url) {
      const same = await ctx.db.query("documents").withIndex("by_url", (q) => q.eq("url", a.url)).collect();
      const live = same.find((d) => canSee(d, user));
      if (live) {
        await ctx.storage.delete(a.storageId);
        badRequest(`هذا الرابط موجود في المكتبة باسم «${live.title}».`);
      }
    }
    const { userId: _u, ...rest } = a;
    return createDocument(ctx, user, { ...rest, sha256: meta?.sha256 ?? undefined });
  },
});

/* ----------------------------------------------------------------- editing */

export const update = mutation({
  args: {
    id: v.id("documents"),
    title: v.optional(v.string()),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    tags: v.optional(v.array(v.string())),
    visibility: v.optional(v.union(v.literal("shared"), v.literal("private"))),
  },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const doc = await editableDoc(ctx, user, a.id);
    const patch: Partial<Doc<"documents">> = { updatedAt: Date.now() };
    if (a.title !== undefined) {
      if (!a.title.trim()) badRequest("العنوان فارغ.");
      patch.title = a.title.trim().slice(0, 300);
    }
    if (a.collectionId !== undefined) {
      const c = a.collectionId ? await ctx.db.get(a.collectionId) : null;
      if (a.collectionId && !c) notFound("المجموعة غير موجودة.");
      patch.collectionId = c?._id;
      patch.collectionName = c?.name;
    }
    if (a.tags !== undefined) patch.tags = [...new Set(a.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 30);
    if (a.visibility !== undefined) {
      if (a.visibility === "private" && doc.ownerId !== user._id) badRequest("يجعل المستند خاصًا من أضافه فقط.");
      patch.visibility = a.visibility;
    }
    await ctx.db.patch(doc._id, patch);
  },
});

export const remove = mutation({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const doc = await editableDoc(ctx, user, id);
    await ctx.db.patch(doc._id, { deletedAt: Date.now(), updatedAt: Date.now() });
  },
});

export const restore = mutation({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const doc = await editableDoc(ctx, user, id, true);
    await ctx.db.patch(doc._id, { deletedAt: undefined, updatedAt: Date.now() });
  },
});

/** Run the pipeline again: after a failure (retry) or on demand (reindex). */
async function rerun(ctx: MutationCtx, id: Id<"documents">) {
  const user = await requireUser(ctx);
  const doc = await editableDoc(ctx, user, id);
  if (["parsing", "chunking", "embedding"].includes(doc.status)) badRequest("المستند قيد المعالجة الآن.");
  if (!doc.storageId && !(await ctx.db.query("bodies").withIndex("by_doc", (q) => q.eq("docId", doc._id)).first())) {
    badRequest("لم يعد الملف الأصلي متاحًا لإعادة المعالجة.");
  }
  await ctx.db.patch(doc._id, { status: "queued", error: undefined, errorKind: undefined, attempts: 0, nextAttemptAt: undefined, updatedAt: Date.now() });
  await enqueueIngest(ctx, doc._id);
}

export const retry = mutation({ args: { id: v.id("documents") }, handler: (ctx, { id }) => rerun(ctx, id) });
export const reindex = mutation({ args: { id: v.id("documents") }, handler: (ctx, { id }) => rerun(ctx, id) });

export const markOpened = mutation({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const doc = await visibleDoc(ctx, user, id);
    await ctx.db.patch(doc._id, { lastOpenedAt: Date.now(), openedCount: doc.openedCount + 1 });
  },
});

/* ---------------------------------------------------------------- internal */

/** Several documents by id, for actions (search, agent). Hidden or deleted ones are left out. */
export const visibleMany = internalQuery({
  args: { userId: v.id("users"), ids: v.array(v.id("documents")) },
  handler: async (ctx, { userId, ids }) => {
    const u = await ctx.db.get(userId);
    if (!u) return [];
    const user = { ...u, role: u.role ?? "member" } as User;
    const out = [];
    for (const id of ids) {
      const d = await ctx.db.get(id);
      if (d && canSee(d, user)) out.push(d);
    }
    return out;
  },
});

/* --------------------------------------------- the same reads, as a given user (agent) */

async function asUser(ctx: Pick<QueryCtx, "db">, userId: Id<"users">): Promise<User> {
  const u = await ctx.db.get(userId);
  if (!u) unauthenticated();
  return { ...u, role: u.role ?? "member" } as User;
}

export const listAs = internalQuery({
  args: { userId: v.id("users"), ...listArgs },
  handler: async (ctx, { userId, ...a }) => listFor(ctx, await asUser(ctx, userId), a),
});

export const getAs = internalQuery({
  args: { userId: v.id("users"), id: v.id("documents") },
  handler: async (ctx, { userId, id }) => {
    const user = await asUser(ctx, userId);
    return docDetail(ctx, await visibleDoc(ctx, user, id), (d) => canSee(d, user));
  },
});

export const readAs = internalQuery({
  args: { userId: v.id("users"), ...readArgs },
  handler: async (ctx, { userId, ...a }) => {
    const r = await readFor(ctx, await asUser(ctx, userId), a);
    return {
      title: r.doc.title,
      collectionName: r.doc.collectionName ?? null,
      sections: r.sections,
      chunks: r.rows.map((c) => ({ chunkId: c._id, ordinal: c.ordinal, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null, kind: c.kind })),
      nextOffset: r.nextOffset,
    };
  },
});
