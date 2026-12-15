// A user's own search history.
import { v } from "onebase/values";
import { mutation, query } from "./_generated/server";
import { requireUser } from "./lib/access";

export const recent = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const user = await requireUser(ctx);
    const rows = await ctx.db.query("searches").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).order("desc").take(300);
    const seen = new Set<string>();
    const items = [];
    for (const s of rows) {
      if (seen.has(s.query)) continue;
      seen.add(s.query);
      items.push({ query: s.query, resultCount: s.resultCount, createdAt: s.createdAt });
      if (items.length >= Math.min(limit ?? 30, 100)) break;
    }
    return { items };
  },
});

export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    for (const s of await ctx.db.query("searches").withIndex("by_owner", (q) => q.eq("ownerId", user._id)).collect()) await ctx.db.delete(s._id);
  },
});
