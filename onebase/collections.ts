// Collections are shared across the library. Anyone may create one; its creator or the
// library owner may rename or remove it. Removing detaches its documents, never deletes them.
import { v } from "onebase/values";
import { mutation, query } from "./_generated/server";
import { canSee, requireUser } from "./lib/access";
import { badRequest, forbidden, notFound } from "./lib/types";

export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const cols = await ctx.db.query("collections").withIndex("by_createdAt").collect();
    const items = [];
    for (const c of cols) {
      const docs = await ctx.db.query("documents").withIndex("by_collection", (q) => q.eq("collectionId", c._id)).collect();
      items.push({ id: c._id, name: c.name, description: c.description ?? "", docCount: docs.filter((d) => canSee(d, user)).length });
    }
    return { items };
  },
});

export const create = mutation({
  args: { name: v.string(), description: v.optional(v.string()) },
  handler: async (ctx, { name, description }) => {
    const user = await requireUser(ctx);
    const clean = name.trim();
    if (!clean) badRequest("اكتب اسم المجموعة.");
    const all = await ctx.db.query("collections").collect();
    if (all.some((c) => c.name === clean)) badRequest("توجد مجموعة بهذا الاسم.");
    const id = await ctx.db.insert("collections", { name: clean, description: description?.trim() || undefined, ownerId: user._id, createdAt: Date.now() });
    return { id };
  },
});

export const update = mutation({
  args: { id: v.id("collections"), name: v.optional(v.string()), description: v.optional(v.string()) },
  handler: async (ctx, { id, name, description }) => {
    const user = await requireUser(ctx);
    const c = await ctx.db.get(id);
    if (!c) notFound("المجموعة غير موجودة.");
    if (c.ownerId !== user._id && user.role !== "owner") forbidden();
    const patch: { name?: string; description?: string } = {};
    if (name !== undefined) {
      if (!name.trim()) badRequest("اكتب اسم المجموعة.");
      patch.name = name.trim();
    }
    if (description !== undefined) patch.description = description.trim();
    await ctx.db.patch(id, patch);
    if (patch.name) {
      for (const d of await ctx.db.query("documents").withIndex("by_collection", (q) => q.eq("collectionId", id)).collect()) {
        await ctx.db.patch(d._id, { collectionName: patch.name });
      }
    }
  },
});

export const remove = mutation({
  args: { id: v.id("collections") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const c = await ctx.db.get(id);
    if (!c) notFound("المجموعة غير موجودة.");
    if (c.ownerId !== user._id && user.role !== "owner") forbidden();
    for (const d of await ctx.db.query("documents").withIndex("by_collection", (q) => q.eq("collectionId", id)).collect()) {
      await ctx.db.patch(d._id, { collectionId: undefined, collectionName: undefined });
    }
    await ctx.db.delete(id);
  },
});
