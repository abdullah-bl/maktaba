// Health: worker, language model, counts and queue. `health` checks live; a cron caches the
// result every minute so `status` (a query) can show it without waiting on the network.
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { requireUser, unauthenticated } from "./lib/access";
import { findProvider, probeProvider } from "./lib/llm";
import type { Health, Settings } from "./lib/types";
import { workerHealth } from "./lib/workerClient";

export const counts = internalQuery({
  args: {},
  handler: async (ctx) => {
    const docs = (await ctx.db.query("documents").collect()).filter((d) => !d.deletedAt);
    let chunks = 0;
    for (const d of docs) chunks += d.chunkCount;
    return {
      counts: {
        documents: docs.length,
        ready: docs.filter((d) => d.status === "ready").length,
        processing: docs.filter((d) => d.status !== "ready" && d.status !== "error").length,
        failed: docs.filter((d) => d.status === "error").length,
        chunks,
        conversations: (await ctx.db.query("conversations").collect()).length,
        reports: (await ctx.db.query("reports").collect()).length,
      },
      queue: {
        pending: docs.filter((d) => d.status === "queued").length,
        running: docs.filter((d) => d.status === "parsing" || d.status === "chunking" || d.status === "embedding").length,
      },
    };
  },
});

async function check(ctx: Pick<ActionCtx, "runQuery">): Promise<Health> {
  const settings: Settings = await ctx.runQuery(internal.settings.load, {});
  const provider = findProvider(settings.llmProviders, settings.llmModel);
  const [worker, llm, c] = await Promise.all([
    workerHealth(),
    provider ? probeProvider(provider) : Promise.resolve({ ok: false, ms: 0, error: "no provider" }),
    ctx.runQuery(internal.system.counts, {}),
  ]);
  return { ok: worker.ok && llm.ok, worker, llm: { ok: llm.ok, model: settings.llmModel || null, ms: llm.ms }, ...c };
}

export const health = action({
  args: {},
  handler: async (ctx): Promise<Health> => {
    if (!(await getAuthUserId(ctx))) unauthenticated();
    const h = await check(ctx);
    await ctx.runMutation(internal.system.cache, { health: h });
    return h;
  },
});

export const refresh = internalAction({
  args: {},
  handler: async (ctx) => {
    await ctx.runMutation(internal.system.cache, { health: await check(ctx) });
  },
});

export const cache = internalMutation({
  args: { health: v.any() },
  handler: async (ctx, { health }) => {
    const row = await ctx.db.query("systemState").withIndex("by_key", (q) => q.eq("key", "health")).first();
    if (row) await ctx.db.patch(row._id, { value: health, updatedAt: Date.now() });
    else await ctx.db.insert("systemState", { key: "health", value: health, updatedAt: Date.now() });
  },
});

export const status = query({
  args: {},
  handler: async (ctx) => {
    await requireUser(ctx);
    const row = await ctx.db.query("systemState").withIndex("by_key", (q) => q.eq("key", "health")).first();
    const folders = await ctx.db.query("watchedFolders").collect();
    return { health: (row?.value as Health | undefined) ?? null, watchedFolders: folders.length, watchedFolderPaths: folders.map((f) => f.path) };
  },
});
