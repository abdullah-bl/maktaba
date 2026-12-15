// Hybrid search (CONTRACT §3 search): full-text over normalised Arabic plus one vector list per
// active embedding model, fused by reciprocal rank, then reranked by the worker when enabled.
// Every step degrades instead of failing: worker down → full-text only; a model missing →
// the others; reranker down → fusion order. `degraded` tells the UI which.
// `hybridSearch` is shared by search.run, the Ask agent, reports and MCP.
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalMutation, internalQuery, query } from "./_generated/server";
import { canSee, requireUser, type User, unauthenticated } from "./lib/access";
import { detectLanguage, lexicalQuery, normalize, stripClitic, surfaceForms } from "./lib/arabic";
import { DEFAULT_RERANKER, isEmbeddingModel, MODEL_FIELDS, MODELS } from "./lib/env";
import { buildSnippet, CANDIDATES_PER_LIST, finalScores, reciprocalRankFusion, RERANK_TOP, type Ranked } from "./lib/fusion";
import type { Hit, Settings } from "./lib/types";
import { badRequest } from "./lib/types";
import { workerEmbed, workerRerank } from "./lib/workerClient";

/** Question words and particles that only add noise to the full-text list. */
const STOP = new Set(["ما", "ماذا", "متي", "هل", "كيف", "لماذا", "اين", "من", "في", "علي", "الي", "عن", "مع", "هي", "هو", "هذا", "هذه", "ذلك", "التي", "الذي", "كان", "كانت", "او", "ثم", "قد", "لا", "لم", "لن", "ان", "بين", "كل", "بعض", "the", "of", "and", "a", "an", "in", "on", "to", "is", "what", "who", "how", "when", "why", "which"]);

export type Scope = { collectionId?: Id<"collections"> | null; docId?: Id<"documents"> | null; docIds?: Id<"documents">[] | null };
const scopeArgs = {
  collectionId: v.optional(v.union(v.id("collections"), v.null())),
  docId: v.optional(v.union(v.id("documents"), v.null())),
  docIds: v.optional(v.union(v.array(v.id("documents")), v.null())),
};

function inScope(d: Doc<"documents">, user: User, s: Scope): boolean {
  return (
    canSee(d, user) &&
    d.status === "ready" &&
    (!s.collectionId || d.collectionId === s.collectionId) &&
    (!s.docId || d._id === s.docId) &&
    (!s.docIds?.length || s.docIds.includes(d._id))
  );
}

async function userOf(ctx: { db: any }, userId: Id<"users">): Promise<User | null> {
  const u = (await ctx.db.get(userId)) as Doc<"users"> | null;
  return u ? ({ ...u, role: u.role ?? "member" } as User) : null;
}

/** Full-text candidates the user may see, best first. */
export const fts = internalQuery({
  args: { userId: v.id("users"), text: v.string(), ...scopeArgs },
  handler: async (ctx, a) => {
    const user = await userOf(ctx, a.userId);
    if (!user || !a.text.trim()) return [];
    const rows = await ctx.db
      .query("chunks")
      .withSearchIndex("search_norm", (q) => (a.docId ? q.search("norm", a.text).eq("docId", a.docId) : q.search("norm", a.text)))
      .take(600);
    const docs = new Map<string, Doc<"documents"> | null>();
    const out: Id<"chunks">[] = [];
    for (const c of rows) {
      if (c.kind === "heading") continue;
      if (!docs.has(c.docId)) docs.set(c.docId, await ctx.db.get(c.docId));
      const d = docs.get(c.docId);
      if (d && inScope(d, user, a)) out.push(c._id);
      if (out.length >= CANDIDATES_PER_LIST) break;
    }
    return out;
  },
});

export type ChunkRow = {
  chunkId: Id<"chunks">;
  docId: Id<"documents">;
  ordinal: number;
  text: string;
  page: number | null;
  sectionPath: string | null;
  kind: string;
  title: string;
  collectionId: string | null;
  collectionName: string | null;
};

/** The chunks behind candidate ids, minus any the user may not see or that are out of scope. */
export const hydrate = internalQuery({
  args: { userId: v.id("users"), ids: v.array(v.id("chunks")), ...scopeArgs },
  handler: async (ctx, a): Promise<ChunkRow[]> => {
    const user = await userOf(ctx, a.userId);
    if (!user) return [];
    const docs = new Map<string, Doc<"documents"> | null>();
    const out: ChunkRow[] = [];
    for (const id of a.ids) {
      const c = await ctx.db.get(id);
      if (!c) continue;
      if (!docs.has(c.docId)) docs.set(c.docId, await ctx.db.get(c.docId));
      const d = docs.get(c.docId);
      if (!d || !inScope(d, user, a)) continue;
      out.push({
        chunkId: c._id, docId: c.docId, ordinal: c.ordinal, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null, kind: c.kind,
        title: d.title, collectionId: d.collectionId ?? null, collectionName: d.collectionName ?? null,
      });
    }
    return out;
  },
});

export type SearchHit = Hit & { chunkId: Id<"chunks">; docId: Id<"documents">; ordinal: number; text: string; models: string[] };
export type HybridResult = {
  query: string;
  lang: string;
  hits: SearchHit[];
  tookMs: number;
  models: Record<string, { ok: boolean; candidates: number; ms: number }>;
  reranked: boolean;
  degraded: string[];
};

function ftsText(raw: string): string {
  const words = normalize(raw).split(" ").filter((w) => w.length >= 2 && !STOP.has(w));
  const terms = words.flatMap((w) => {
    const s = stripClitic(w);
    return s ? [w, s] : [w];
  });
  return terms.length ? [...new Set(terms)].slice(0, 16).join(" ") : lexicalQuery(raw).text;
}

export async function hybridSearch(
  ctx: Pick<ActionCtx, "runQuery" | "vectorSearch">,
  userId: Id<"users">,
  raw: string,
  opts: Scope & { models?: string[]; rerank?: boolean; limit?: number; settings?: Settings } = {},
): Promise<HybridResult> {
  const started = Date.now();
  const queryText = raw.trim().slice(0, 500);
  const settings: Settings = opts.settings ?? (await ctx.runQuery(internal.settings.load, {}));
  const scope: Scope = { collectionId: opts.collectionId ?? null, docId: opts.docId ?? null, docIds: opts.docIds ?? null };
  const degraded: string[] = [];
  const models: HybridResult["models"] = {};
  const lists: Ranked[][] = [];
  const fromModels = new Map<string, string[]>();

  // full text
  const t0 = Date.now();
  const ftsIds: Id<"chunks">[] = await ctx.runQuery(internal.search.fts, { userId, text: ftsText(queryText), ...scope });
  models.fts = { ok: true, candidates: ftsIds.length, ms: Date.now() - t0 };
  lists.push(ftsIds.map((id, i) => ({ key: id, score: 1 / (i + 1) })));
  ftsIds.forEach((id) => fromModels.set(id, ["fts"]));

  // vectors, one list per model
  const wanted = (opts.models?.length ? opts.models : settings.activeEmbedModels).filter(isEmbeddingModel);
  let workerDown = false;
  await Promise.all(
    wanted.map(async (model) => {
      const t = Date.now();
      try {
        const { vectors } = await workerEmbed(model, [queryText], "query", MODELS[model], { timeoutMs: 30_000 });
        const filter = scope.docId ? (q: any) => q.eq("docId", scope.docId) : undefined;
        const res = (await ctx.vectorSearch("chunks", MODEL_FIELDS[model].index as never, { vector: vectors[0]!, limit: 160, ...(filter ? { filter } : {}) } as never)) as { _id: Id<"chunks">; _score: number }[];
        lists.push(res.map((r) => ({ key: r._id, score: r._score })));
        for (const r of res) fromModels.set(r._id, [...(fromModels.get(r._id) ?? []), model]);
        models[model] = { ok: true, candidates: res.length, ms: Date.now() - t };
      } catch (e) {
        models[model] = { ok: false, candidates: 0, ms: Date.now() - t };
        const code = (e as { code?: string }).code;
        if (code === "unreachable" || code === "timeout") workerDown = true;
        else degraded.push(`model_unavailable:${model}`);
      }
    }),
  );
  if (workerDown) degraded.push("worker_down");
  if (wanted.length && wanted.every((m) => !models[m]?.ok)) degraded.push("bm25_only");

  // fuse, keep what the user may see (vector lists are not filtered by visibility yet)
  const fused = reciprocalRankFusion(lists);
  const rows: ChunkRow[] = await ctx.runQuery(internal.search.hydrate, { userId, ids: fused.slice(0, 240).map((f) => f.key as Id<"chunks">), ...scope });
  const byId = new Map(rows.map((r) => [r.chunkId as string, r]));
  const visible = fused.filter((f) => byId.has(f.key) && byId.get(f.key)!.kind !== "heading");

  // rerank the top of the fused list
  let reranked: Ranked[] | null = null;
  const wantRerank = (opts.rerank ?? true) && settings.rerankerEnabled && !workerDown && visible.length > 1;
  if (wantRerank) {
    const t = Date.now();
    try {
      const window = visible.slice(0, RERANK_TOP);
      const scores = await workerRerank(settings.rerankerId ?? DEFAULT_RERANKER, queryText, window.map((f) => {
        const r = byId.get(f.key)!;
        return { ref: f.key, text: r.sectionPath ? `${r.sectionPath}\n${r.text}` : r.text, title: r.title };
      }), { timeoutMs: 60_000 });
      reranked = window.map((f) => ({ key: f.key, score: scores.get(f.key) ?? 0 })).sort((a, b) => b.score - a.score);
      models.reranker = { ok: true, candidates: window.length, ms: Date.now() - t };
    } catch {
      models.reranker = { ok: false, candidates: 0, ms: Date.now() - t };
      degraded.push("no_reranker");
    }
  } else if ((opts.rerank ?? true) && !settings.rerankerEnabled) {
    // switched off on purpose: not a degradation
  } else if ((opts.rerank ?? true) && workerDown) {
    degraded.push("no_reranker");
  }

  const scores = finalScores(visible, reranked);
  const order = reranked ? [...reranked.map((r) => r.key), ...visible.map((f) => f.key).filter((k) => !reranked!.some((r) => r.key === k))] : visible.map((f) => f.key);
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 60);
  const forms = surfaceForms(queryText);
  const hits: SearchHit[] = order.slice(0, limit).map((key, i) => {
    const r = byId.get(key)!;
    const { snippet, highlights } = buildSnippet(r.text, forms);
    return {
      ref: `R${i + 1}`,
      chunkId: r.chunkId,
      docId: r.docId,
      ordinal: r.ordinal,
      text: r.text,
      title: r.title,
      snippet,
      highlights,
      page: r.page,
      sectionPath: r.sectionPath,
      kind: r.kind,
      score: Math.round((scores.get(key) ?? 0) * 1000) / 1000,
      collectionId: r.collectionId,
      collectionName: r.collectionName,
      models: fromModels.get(key) ?? [],
    };
  });
  return { query: queryText, lang: detectLanguage(queryText), hits, tookMs: Date.now() - started, models, reranked: !!reranked, degraded: [...new Set(degraded)] };
}

/** The response shape the web expects: hits plus the same hits grouped by document. */
export function toResponse(r: HybridResult) {
  const hits = r.hits.map(({ text: _t, ordinal: _o, models: _m, ...h }) => h);
  const groups = new Map<string, { docId: string; title: string; hits: typeof hits; bestScore: number }>();
  for (const h of hits) {
    const g = groups.get(h.docId) ?? { docId: h.docId, title: h.title, hits: [], bestScore: 0 };
    g.hits.push(h);
    g.bestScore = Math.max(g.bestScore, h.score);
    groups.set(h.docId, g);
  }
  return {
    queryId: crypto.randomUUID(),
    query: r.query,
    lang: r.lang,
    hits,
    documents: [...groups.values()],
    total: hits.length,
    tookMs: r.tookMs,
    models: r.models,
    reranked: r.reranked,
    degraded: r.degraded,
  };
}

export const run = action({
  args: {
    query: v.string(),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    docId: v.optional(v.union(v.id("documents"), v.null())),
    models: v.optional(v.array(v.string())),
    rerank: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    saveHistory: v.optional(v.boolean()),
  },
  handler: async (ctx, a) => {
    const userId = (await getAuthUserId(ctx)) as Id<"users"> | null;
    if (!userId) unauthenticated();
    if (!a.query.trim()) badRequest("اكتب ما تبحث عنه.");
    const r = await hybridSearch(ctx, userId, a.query, a);
    if (a.saveHistory !== false) await ctx.runMutation(internal.search.record, { userId, query: r.query, resultCount: r.hits.length, latencyMs: r.tookMs });
    return toResponse(r);
  },
});

export const record = internalMutation({
  args: { userId: v.id("users"), query: v.string(), resultCount: v.number(), latencyMs: v.number() },
  handler: async (ctx, a) => {
    await ctx.db.insert("searches", { ownerId: a.userId, query: a.query, resultCount: a.resultCount, latencyMs: a.latencyMs, createdAt: Date.now() });
  },
});

export const suggest = query({
  args: { q: v.string() },
  handler: async (ctx, { q }) => {
    const user = await requireUser(ctx);
    const nq = normalize(q);
    const past = (await ctx.db.query("searches").withIndex("by_owner", (x) => x.eq("ownerId", user._id)).order("desc").take(100)).map((s) => s.query);
    const docs = (await ctx.db.query("documents").withIndex("by_createdAt").order("desc").take(500)).filter((d) => canSee(d, user));
    const pool = [...new Set([...past, ...docs.map((d) => d.title), ...docs.flatMap((d) => d.keywords)])];
    return { suggestions: (nq ? pool.filter((s) => normalize(s).includes(nq)) : pool).slice(0, 8) };
  },
});
