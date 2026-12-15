// Library settings: one row (key "app") merged over the env defaults (lib/env.ts).
// API keys never leave the server: the owner sees "***" for a stored key, members see "".
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { requireLibraryOwner, requireUser } from "./lib/access";
import { isEmbeddingModel, mergeSettings } from "./lib/env";
import { listModels, type ModelList } from "./lib/llm";
import { badRequest, forbidden, type LlmProvider, type Settings } from "./lib/types";

export async function loadSettings(ctx: Pick<QueryCtx, "db">): Promise<Settings> {
  const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
  return mergeSettings(row?.value);
}

function forClient(s: Settings, owner: boolean): Settings {
  return { ...s, llmProviders: s.llmProviders.map((p) => ({ ...p, apiKey: owner && p.apiKey ? "***" : "" })) };
}

/** Full settings, keys included: for actions only. */
export const load = internalQuery({ args: {}, handler: (ctx) => loadSettings(ctx) });

export const get = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    return forClient(await loadSettings(ctx), user.role === "owner");
  },
});

const provider = v.object({
  id: v.string(),
  label: v.string(),
  baseUrl: v.string(),
  apiKey: v.optional(v.string()),
  models: v.array(v.object({ id: v.string(), label: v.string() })),
});

export const update = mutation({
  args: {
    activeEmbedModels: v.optional(v.array(v.string())),
    rerankerEnabled: v.optional(v.boolean()),
    rerankerId: v.optional(v.union(v.string(), v.null())),
    linksMinSemantic: v.optional(v.number()),
    llmProviderId: v.optional(v.string()),
    llmModel: v.optional(v.string()),
    llmProviders: v.optional(v.array(provider)),
    signUpOpen: v.optional(v.boolean()),
    allowPrivateUrls: v.optional(v.boolean()),
    defaultCollectionId: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, patch) => {
    await requireLibraryOwner(ctx);
    const cur = await loadSettings(ctx);
    if (patch.activeEmbedModels) {
      const bad = patch.activeEmbedModels.filter((m) => !isEmbeddingModel(m));
      if (bad.length) badRequest(`نموذج غير معروف: ${bad.join("، ")}`);
      if (!patch.activeEmbedModels.length) badRequest("اختر نموذج تضمين واحدًا على الأقل.");
    }
    if (patch.linksMinSemantic !== undefined && !(patch.linksMinSemantic >= 0 && patch.linksMinSemantic <= 1)) {
      badRequest("حد الربط بين 0 و1.");
    }
    let providers: LlmProvider[] | undefined;
    if (patch.llmProviders) {
      providers = patch.llmProviders.map((p) => {
        if (!/^https?:\/\//.test(p.baseUrl.trim())) badRequest(`عنوان خادم «${p.label}» غير صالح.`);
        const stored = cur.llmProviders.find((x) => x.id === p.id);
        const apiKey = !p.apiKey || p.apiKey === "***" ? (p.apiKey === "***" ? stored?.apiKey ?? "" : "") : p.apiKey;
        return { id: p.id, label: p.label.trim() || p.id, baseUrl: p.baseUrl.trim().replace(/\/+$/, ""), apiKey, models: p.models };
      });
    }
    const next: Settings = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), ...(providers ? { llmProviders: providers } : {}) } as Settings;
    const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
    if (row) await ctx.db.patch(row._id, { value: next, updatedAt: Date.now() });
    else await ctx.db.insert("settings", { key: "app", value: next, updatedAt: Date.now() });
    return forClient(next, true);
  },
});

export const discoverModels = action({
  args: { providerId: v.string(), baseUrl: v.string(), apiKey: v.optional(v.string()) },
  handler: async (ctx, a): Promise<ModelList> => {
    const id = await getAuthUserId(ctx);
    const user = id ? await ctx.runQuery(internal.account.byId, { id: id as Id<"users"> }) : null;
    if (user?.role !== "owner") forbidden("اكتشاف النماذج متاح لمالك المكتبة فقط.");
    const s: Settings = await ctx.runQuery(internal.settings.load, {});
    const stored = s.llmProviders.find((p) => p.id === a.providerId);
    const apiKey = !a.apiKey || a.apiKey === "***" ? stored?.apiKey ?? "" : a.apiKey;
    const baseUrl = a.baseUrl.trim();
    if (!/^https?:\/\//.test(baseUrl)) badRequest("اكتب عنوان الخادم كاملًا، مثل http://127.0.0.1:1234/v1");
    return listModels({ baseUrl, apiKey });
  },
});
