// One timeline of what the user did: searches, conversations, reports, documents opened.
import { v } from "onebase/values";
import { mutation, query } from "./_generated/server";
import { canSee, requireUser } from "./lib/access";

export const recent = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const user = await requireUser(ctx);
    const n = Math.min(limit ?? 40, 200);
    const searches = await ctx.db.query("searches").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").take(n * 3);
    const seen = new Set<string>();
    const convs = await ctx.db.query("conversations").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").take(n);
    const reports = await ctx.db.query("reports").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").take(n);
    // "opened" is tracked per document, not per user: show the ones this user can see
    const docs = (await ctx.db.query("documents").withIndex("by_createdAt").collect()).filter((d) => d.lastOpenedAt && canSee(d, user));
    const items = [
      ...searches.filter((s) => !seen.has(s.query) && seen.add(s.query)).map((s) => ({ kind: "search" as const, at: s.createdAt, title: s.query, subtitle: `${s.resultCount} نتيجة`, resume: { type: "search" as const, query: s.query } })),
      ...convs.map((c) => ({ kind: "conversation" as const, at: c.lastMessageAt, title: c.title, subtitle: `${c.messageCount} رسائل`, resume: { type: "conversation" as const, id: c._id } })),
      ...reports.map((r) => ({ kind: "report" as const, at: r.updatedAt, title: r.title, subtitle: r.topic === r.title ? null : r.topic, resume: { type: "report" as const, id: r._id } })),
      ...docs.map((d) => ({ kind: "document" as const, at: d.lastOpenedAt!, title: d.title, subtitle: d.collectionName ?? null, resume: { type: "document" as const, id: d._id } })),
    ].sort((a, b) => b.at - a.at);
    return { items: items.slice(0, n) };
  },
});

export const clear = mutation({
  args: { kinds: v.optional(v.array(v.string())) },
  handler: async (ctx, { kinds }) => {
    const user = await requireUser(ctx);
    const k = new Set(kinds ?? ["search", "conversation", "report", "document"]);
    if (k.has("search")) for (const s of await ctx.db.query("searches").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).collect()) await ctx.db.delete(s._id);
    if (k.has("conversation")) {
      for (const c of await ctx.db.query("conversations").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).collect()) {
        for (const m of await ctx.db.query("messages").withIndex("by_conversation", (q) => q.eq("conversationId", c._id)).collect()) await ctx.db.delete(m._id);
        await ctx.db.delete(c._id);
      }
    }
    if (k.has("report")) {
      for (const r of await ctx.db.query("reports").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).collect()) {
        if (r.status !== "running" && r.status !== "queued") await ctx.db.delete(r._id);
      }
    }
    if (k.has("document")) {
      for (const d of await ctx.db.query("documents").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).collect()) {
        if (d.lastOpenedAt) await ctx.db.patch(d._id, { lastOpenedAt: undefined });
      }
    }
  },
});
