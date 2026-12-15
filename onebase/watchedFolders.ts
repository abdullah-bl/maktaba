// Watched folders: the library owner names folders on this machine; a scan (by hand, or every
// 10 minutes by cron) adds new files, re-processes changed ones and marks vanished ones
// `removed` (their documents stay). Documents from a folder belong to the library owner.
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { enqueueIngest } from "./documents";
import { requireLibraryOwner, unauthenticated } from "./lib/access";
import { resolveHome } from "./lib/env";
import { kindOf, SUPPORTED_KINDS } from "./lib/shapes";
import { badRequest, forbidden, notFound } from "./lib/types";

const MAX_FILE = 256 * 1024 * 1024;
const MAX_NEW_PER_SCAN = 300;

export const list = query({
  args: {},
  handler: async (ctx) => {
    await requireLibraryOwner(ctx);
    const rows = await ctx.db.query("watchedFolders").collect();
    return { items: rows.map((f) => ({ id: f._id, path: f.path, enabled: f.enabled, recursive: f.recursive, lastScanAt: f.lastScanAt ?? null, addedCount: f.addedCount })) };
  },
});

export const upsert = mutation({
  args: { path: v.string(), enabled: v.optional(v.boolean()), recursive: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await requireLibraryOwner(ctx);
    const raw = a.path.trim();
    if (!raw) badRequest("اكتب مسار المجلد.");
    const path = resolve(resolveHome(raw));
    if (!isAbsolute(path)) badRequest("اكتب مسارًا كاملًا للمجلد.");
    const cur = await ctx.db.query("watchedFolders").withIndex("by_path", (q) => q.eq("path", path)).first();
    if (cur) {
      await ctx.db.patch(cur._id, { enabled: a.enabled ?? cur.enabled, recursive: a.recursive ?? cur.recursive, updatedAt: Date.now() });
      return { id: cur._id };
    }
    const id = await ctx.db.insert("watchedFolders", { path, enabled: a.enabled ?? true, recursive: a.recursive ?? true, addedCount: 0, updatedAt: Date.now() });
    return { id };
  },
});

export const remove = mutation({
  args: { id: v.id("watchedFolders") },
  handler: async (ctx, { id }) => {
    await requireLibraryOwner(ctx);
    if (!(await ctx.db.get(id))) notFound("المجلد غير موجود.");
    await ctx.db.delete(id);
  },
});

/* -------------------------------------------------------------------- scan */

export const plan = internalQuery({
  args: {},
  handler: async (ctx) => {
    const owner = await ctx.db.query("users").withIndex("by_role", (q) => q.eq("role", "owner")).first();
    const folders = (await ctx.db.query("watchedFolders").collect()).filter((f) => f.enabled);
    const known: { id: Id<"documents">; path: string; mtime: number | null; size: number | null; state: string | null; deleted: boolean; status: string }[] = [];
    for (const d of await ctx.db.query("documents").withIndex("by_owner", (q) => q.eq("ownerId", owner?._id as Id<"users">)).collect()) {
      if (d.folderPath) known.push({ id: d._id, path: d.folderPath, mtime: d.folderMtime ?? null, size: d.folderSize ?? null, state: d.folderState ?? null, deleted: !!d.deletedAt, status: d.status });
    }
    return { ownerId: owner?._id ?? null, folders: folders.map((f) => ({ id: f._id, path: f.path, recursive: f.recursive })), known };
  },
});

export const replaceFile = internalMutation({
  args: { docId: v.id("documents"), storageId: v.id("_storage"), mtime: v.number(), size: v.number() },
  handler: async (ctx, a) => {
    const d = await ctx.db.get(a.docId);
    if (!d) return;
    if (d.storageId) await ctx.storage.delete(d.storageId).catch(() => undefined);
    const meta = await ctx.storage.getMetadata(a.storageId);
    await ctx.db.patch(a.docId, { storageId: a.storageId, sha256: meta?.sha256 ?? undefined, folderMtime: a.mtime, folderSize: a.size, folderState: "present", status: "queued", error: undefined, attempts: 0, updatedAt: Date.now() });
    await enqueueIngest(ctx, a.docId);
  },
});

export const markState = internalMutation({
  args: { ids: v.array(v.id("documents")), state: v.union(v.literal("present"), v.literal("removed")) },
  handler: async (ctx, { ids, state }) => {
    for (const id of ids) await ctx.db.patch(id, { folderState: state });
  },
});

export const scanned = internalMutation({
  args: { id: v.id("watchedFolders"), added: v.number() },
  handler: async (ctx, { id, added }) => {
    const f = await ctx.db.get(id);
    if (f) await ctx.db.patch(id, { lastScanAt: Date.now(), addedCount: f.addedCount + added, updatedAt: Date.now() });
  },
});

async function walk(dir: string, recursive: boolean): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (recursive) out.push(...(await walk(p, true)));
    } else if (e.isFile() && SUPPORTED_KINDS.has(kindOf(e.name))) out.push(p);
  }
  return out;
}

async function scanFolders(ctx: ActionCtx): Promise<{ added: number; updated: number; removed: number }> {
  const p = await ctx.runQuery(internal.watchedFolders.plan, {});
  const totals = { added: 0, updated: 0, removed: 0 };
  if (!p.ownerId) return totals;
  const known = new Map(p.known.map((k) => [k.path, k]));
  for (const f of p.folders) {
    let added = 0;
    const files = await walk(f.path, f.recursive);
    const seen = new Set(files);
    for (const file of files) {
      let st;
      try {
        st = await stat(file);
      } catch {
        continue;
      }
      if (st.size === 0 || st.size > MAX_FILE) continue;
      const k = known.get(file);
      if (k?.deleted) continue; // the user removed it from the library: leave it out
      const mtime = Math.floor(st.mtimeMs);
      if (k && k.mtime === mtime && k.size === st.size) {
        if (k.state === "removed") await ctx.runMutation(internal.watchedFolders.markState, { ids: [k.id], state: "present" });
        continue;
      }
      if (!k && totals.added >= MAX_NEW_PER_SCAN) continue; // the rest on the next scan
      const name = file.slice(file.lastIndexOf("/") + 1);
      const storageId = await ctx.storage.store(new Blob([await readFile(file)]));
      if (k) {
        await ctx.runMutation(internal.watchedFolders.replaceFile, { docId: k.id, storageId, mtime, size: st.size });
        totals.updated++;
      } else {
        try {
          await ctx.runMutation(internal.documents.createFromFile, {
            userId: p.ownerId, title: name.replace(/\.[^.]+$/, ""), sourceKind: "folder", kind: kindOf(name), filename: name,
            storageId, folderPath: file, folderMtime: mtime, folderSize: st.size,
          });
          added++;
          totals.added++;
        } catch {
          await ctx.storage.delete(storageId).catch(() => undefined);
        }
      }
    }
    const gone = p.known.filter((k) => k.path.startsWith(`${f.path}/`) && !seen.has(k.path) && k.state !== "removed" && !k.deleted).map((k) => k.id);
    if (gone.length) await ctx.runMutation(internal.watchedFolders.markState, { ids: gone, state: "removed" });
    totals.removed += gone.length;
    await ctx.runMutation(internal.watchedFolders.scanned, { id: f.id, added });
  }
  return totals;
}

export const scan = action({
  args: {},
  handler: async (ctx): Promise<{ added: number; updated: number; removed: number }> => {
    const id = await getAuthUserId(ctx);
    if (!id) unauthenticated();
    const u = await ctx.runQuery(internal.account.byId, { id: id as Id<"users"> });
    if (u?.role !== "owner") forbidden("فحص المجلدات متاح لمالك المكتبة فقط.");
    return scanFolders(ctx);
  },
});

export const scanAll = internalAction({ args: {}, handler: async (ctx) => void (await scanFolders(ctx)) });
