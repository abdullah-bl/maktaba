// Lake settings: one row (key "app") merged over env defaults (lib/env.ts). No secrets here.
import { v } from "onebase/values";
import { internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { isEmbeddingModel, mergeSettings } from "./lib/env";
import { badRequest, type Settings } from "./lib/types";

export async function loadSettings(ctx: Pick<QueryCtx, "db">): Promise<Settings> {
  const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
  return mergeSettings(row?.value);
}

export const load = internalQuery({ args: {}, handler: (ctx) => loadSettings(ctx) });

export const get = query({ args: {}, handler: (ctx) => loadSettings(ctx) });

export const set = mutation({
  args: {
    embeddingModels: v.optional(v.array(v.string())),
    rerank: v.optional(v.boolean()),
    semanticLinkThreshold: v.optional(v.number()),
    labelThreshold: v.optional(v.number()),
    llmModel: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, patch) => {
    const cur = await loadSettings(ctx);
    if (patch.embeddingModels) {
      const bad = patch.embeddingModels.filter((m) => !isEmbeddingModel(m));
      if (bad.length) badRequest(`نموذج غير معروف: ${bad.join("، ")}`);
    }
    for (const k of ["semanticLinkThreshold", "labelThreshold"] as const) {
      const x = patch[k];
      if (x !== undefined && !(x >= 0 && x <= 1)) badRequest("الحدود بين 0 و1.");
    }
    const next: Settings = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, x]) => x !== undefined)) } as Settings;
    const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
    if (row) await ctx.db.patch(row._id, { value: next, updatedAt: Date.now() });
    else await ctx.db.insert("settings", { key: "app", value: next, updatedAt: Date.now() });
    return null;
  },
});
