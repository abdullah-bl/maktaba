// Health and status (CONTRACT §3 system:status). A cron checks the worker and the LLM every minute
// and caches the result, so `status` (a query) never waits on the network.
import { resolve } from "node:path";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import { action, type ActionCtx, internalAction, internalMutation, query, type QueryCtx } from "./_generated/server";
import { appPort, envProviders } from "./lib/env";
import { findProvider, probeProvider } from "./lib/llm";
import type { Settings } from "./lib/types";
import { workerHealth } from "./lib/workerClient";

export const VERSION = "2.0.0";

type Health = { worker: { ok: boolean; models: string[]; error: string | null }; llm: { ok: boolean; model: string | null; error: string | null }; checkedAt: number };

async function check(ctx: Pick<ActionCtx, "runQuery">): Promise<Health> {
  const settings: Settings = await ctx.runQuery(internal.settings.load, {});
  const providers = envProviders();
  const provider = (settings.llmModel && findProvider(providers, settings.llmModel)) || providers[0] || null;
  const [w, l] = await Promise.all([workerHealth(), provider ? probeProvider(provider) : Promise.resolve({ ok: false, ms: 0, error: "no LLM provider configured (LLM_PROVIDERS)" })]);
  return {
    worker: { ok: w.ok, models: Object.entries(w.models).filter(([, loaded]) => loaded).map(([m]) => m), error: w.ok ? null : "the model worker is unreachable" },
    llm: { ok: l.ok, model: settings.llmModel, error: l.error },
    checkedAt: Date.now(),
  };
}

export const refresh = internalAction({
  args: {},
  handler: async (ctx) => {
    await ctx.runMutation(internal.system.cache, { health: await check(ctx) });
  },
});

/** Check now (the UI's "refresh" button); `status` picks it up. */
export const checkNow = action({
  args: {},
  handler: async (ctx) => {
    const h = await check(ctx);
    await ctx.runMutation(internal.system.cache, { health: h });
    return h;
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

async function queueCounts(ctx: QueryCtx, name: "sync" | "process") {
  const q = ctx.components[name];
  const count = async (state: "pending" | "running") => {
    let n = 0;
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page: { page: unknown[]; isDone: boolean; continueCursor: string } = await q.list({ state, paginationOpts: { numItems: 500, cursor } });
      n += page.page.length;
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    return n;
  };
  return { pending: await count("pending"), running: await count("running") };
}

export function mcpInfo() {
  const url = `http://127.0.0.1:${appPort()}/mcp`;
  const script = resolve(process.cwd(), "scripts/mcp-stdio.ts");
  return { url, stdio: `bun ${script}` };
}

export const status = query({
  args: {},
  handler: async (ctx) => {
    const row = await ctx.db.query("systemState").withIndex("by_key", (q) => q.eq("key", "health")).first();
    const h = (row?.value as Health | undefined) ?? null;
    return {
      worker: h?.worker ?? { ok: false, models: [], error: "not checked yet" },
      llm: h?.llm ?? { ok: false, model: null, error: "not checked yet" },
      queues: { sync: await queueCounts(ctx, "sync"), process: await queueCounts(ctx, "process") },
      mcp: mcpInfo(),
      version: VERSION,
      checkedAt: h?.checkedAt ?? null,
    };
  },
});
