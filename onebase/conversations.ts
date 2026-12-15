// A user's Ask conversations. Messages live in messages.ts; the agent in agent.ts.
import { v } from "onebase/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { own, requireUser } from "./lib/access";
import { badRequest } from "./lib/types";
import { messageView } from "./messages";

export const NEW_TITLE = "محادثة جديدة";

export function convSummary(c: Doc<"conversations">) {
  return { id: c._id, title: c.title, messageCount: c.messageCount, lastMessageAt: c.lastMessageAt, createdAt: c.createdAt };
}

export const list = query({
  args: { limit: v.optional(v.number()), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const rows = await ctx.db.query("conversations").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").collect();
    const start = a.cursor ? Number(a.cursor) || 0 : 0;
    const limit = Math.min(Math.max(a.limit ?? 50, 1), 200);
    return { items: rows.slice(start, start + limit).map(convSummary), nextCursor: start + limit < rows.length ? String(start + limit) : null };
  },
});

export const get = query({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    const c = own(await ctx.db.get(id), user, "المحادثة");
    const messages = await ctx.db.query("messages").withIndex("by_conversation", (q) => q.eq("conversationId", c._id)).collect();
    return { conversation: convSummary(c), messages: messages.map(messageView) };
  },
});

export const create = mutation({
  args: { title: v.optional(v.string()) },
  handler: async (ctx, { title }) => {
    const user = await requireUser(ctx);
    const now = Date.now();
    const id = await ctx.db.insert("conversations", { ownerId: user._id, title: title?.trim().slice(0, 120) || NEW_TITLE, messageCount: 0, lastMessageAt: now, createdAt: now });
    return { id };
  },
});

export const rename = mutation({
  args: { id: v.id("conversations"), title: v.string() },
  handler: async (ctx, { id, title }) => {
    const user = await requireUser(ctx);
    own(await ctx.db.get(id), user, "المحادثة");
    if (!title.trim()) badRequest("العنوان فارغ.");
    await ctx.db.patch(id, { title: title.trim().slice(0, 120) });
  },
});

export const remove = mutation({
  args: { id: v.id("conversations") },
  handler: async (ctx, { id }) => {
    const user = await requireUser(ctx);
    own(await ctx.db.get(id), user, "المحادثة");
    for (const m of await ctx.db.query("messages").withIndex("by_conversation", (q) => q.eq("conversationId", id)).collect()) {
      if (m.status === "running") await ctx.db.patch(m._id, { cancelRequested: true });
      await ctx.db.delete(m._id);
    }
    await ctx.db.delete(id);
  },
});
