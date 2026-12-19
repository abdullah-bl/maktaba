// Hybrid search (CONTRACT §3 search:run): full text over normalised Arabic plus one vector list per
// enabled embedding model, fused by reciprocal rank, then reranked by the worker when enabled.
// Every step degrades instead of failing: worker down → full text only; a model missing → the
// others; reranker down → fusion order. `degraded` says which.
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalQuery } from "./_generated/server";
import { lexicalQuery, normalize, stripClitic, surfaceForms } from "./lib/arabic";
import { DEFAULT_RERANKER, isEmbeddingModel, MODEL_FIELDS, MODELS } from "./lib/env";
import { buildSnippet, CANDIDATES_PER_LIST, finalScores, reciprocalRankFusion, RERANK_TOP, type Ranked } from "./lib/fusion";
import { badRequest, type Settings } from "./lib/types";
import { workerEmbed, workerRerank } from "./lib/workerClient";

/** Question words and particles that only add noise to the full-text list. */
const STOP = new Set(["ما", "ماذا", "متي", "هل", "كيف", "لماذا", "اين", "من", "في", "علي", "الي", "عن", "مع", "هي", "هو", "هذا", "هذه", "ذلك", "التي", "الذي", "كان", "كانت", "او", "ثم", "قد", "لا", "لم", "لن", "ان", "بين", "كل", "بعض", "the", "of", "and", "a", "an", "in", "on", "to", "is", "what", "who", "how", "when", "why", "which"]);

export type Scope = { datasetIds: Id<"datasets">[] | null; labelIds: Id<"labels">[] | null; from: number | null; to: number | null };

const scopeV = {
  datasetIds: v.union(v.array(v.id("datasets")), v.null()),
  labelIds: v.union(v.array(v.id("labels")), v.null()),
  from: v.union(v.number(), v.null()),
  to: v.union(v.number(), v.null()),
};

export type ChunkRow = {
  chunkId: Id<"chunks">;
  recordId: Id<"records">;
  datasetId: Id<"datasets">;
  datasetName: string;
  ordinal: number;
  text: string;
  page: number | null;
  sectionPath: string | null;
  kind: string;
  title: string;
};

async function makeFilter(ctx: { db: any }, s: Scope) {
  const datasets = new Map<string, Doc<"datasets"> | null>();
  const records = new Map<string, Doc<"records"> | null>();
  const labelled: Set<string> | null = s.labelIds?.length ? new Set() : null;
  if (labelled) {
    for (const lid of s.labelIds!) {
      for (const rl of (await ctx.db.query("recordLabels").withIndex("by_label", (q: any) => q.eq("labelId", lid)).collect()) as Doc<"recordLabels">[]) if (rl.status !== "rejected") labelled.add(rl.recordId);
    }
  }
  const allowedDs = s.datasetIds?.length ? new Set<string>(s.datasetIds) : null;
  return {
    datasets,
    records,
    async ok(c: Doc<"chunks">): Promise<boolean> {
      if (allowedDs && !allowedDs.has(c.datasetId)) return false;
      if (labelled && !labelled.has(c.recordId)) return false;
      if (!datasets.has(c.datasetId)) datasets.set(c.datasetId, await ctx.db.get(c.datasetId));
      if (!datasets.get(c.datasetId)) return false;
      if (!records.has(c.recordId)) records.set(c.recordId, await ctx.db.get(c.recordId));
      const r = records.get(c.recordId);
      if (!r || r.removedAt) return false;
      if (s.from !== null && (r.date === null || r.date < s.from)) return false;
      if (s.to !== null && (r.date === null || r.date > s.to)) return false;
      return true;
    },
  };
}

/** Full-text candidates in scope, best first. */
export const fts = internalQuery({
  args: { text: v.string(), ...scopeV },
  handler: async (ctx, a) => {
    if (!a.text.trim()) return [];
    const one = a.datasetIds?.length === 1 ? a.datasetIds[0]! : null;
    const rows = await ctx.db
      .query("chunks")
      .withSearchIndex("search_norm", (q) => (one ? q.search("norm", a.text).eq("datasetId", one) : q.search("norm", a.text)))
      .take(600);
    const f = await makeFilter(ctx, a);
    const out: Id<"chunks">[] = [];
    for (const c of rows) {
      if (c.kind === "heading") continue;
      if (await f.ok(c)) out.push(c._id);
      if (out.length >= CANDIDATES_PER_LIST) break;
    }
    return out;
  },
});

/** The chunks behind candidate ids, minus any out of scope. */
export const hydrate = internalQuery({
  args: { ids: v.array(v.id("chunks")), ...scopeV },
  handler: async (ctx, a): Promise<ChunkRow[]> => {
    const f = await makeFilter(ctx, a);
    const out: ChunkRow[] = [];
    for (const id of a.ids) {
      const c = await ctx.db.get(id);
      if (!c || !(await f.ok(c))) continue;
      const r = f.records.get(c.recordId)!;
      out.push({ chunkId: c._id, recordId: c.recordId, datasetId: c.datasetId, datasetName: f.datasets.get(c.datasetId)?.name ?? "", ordinal: c.ordinal, text: c.text, page: c.page ?? null, sectionPath: c.sectionPath ?? null, kind: c.kind, title: r.title });
    }
    return out;
  },
});

function ftsText(raw: string): string {
  const words = normalize(raw).split(" ").filter((w) => w.length >= 2 && !STOP.has(w));
  const terms = words.flatMap((w) => {
    const s = stripClitic(w);
    return s ? [w, s] : [w];
  });
  return terms.length ? [...new Set(terms)].slice(0, 16).join(" ") : lexicalQuery(raw).text;
}

export type SearchHit = { recordId: string; datasetId: string; datasetName: string; title: string; snippet: string; highlights: [number, number][]; score: number; chunkOrdinal: number; page: number | null };
export type SearchResult = { hits: SearchHit[]; latencyMs: number; models: string[]; degraded: string[] };

export async function hybridSearch(
  ctx: Pick<ActionCtx, "runQuery" | "vectorSearch">,
  a: { q: string; datasetIds?: Id<"datasets">[] | null; labelIds?: Id<"labels">[] | null; from?: number | null; to?: number | null; limit?: number | null },
): Promise<SearchResult> {
  const started = Date.now();
  const queryText = a.q.trim().slice(0, 500);
  if (!queryText) badRequest("اكتب ما تبحث عنه.");
  const settings: Settings = await ctx.runQuery(internal.settings.load, {});
  const scope: Scope = { datasetIds: a.datasetIds?.length ? a.datasetIds : null, labelIds: a.labelIds?.length ? a.labelIds : null, from: a.from ?? null, to: a.to ?? null };
  const degraded: string[] = [];
  const used: string[] = ["fts"];
  const lists: Ranked[][] = [];

  const ftsIds: Id<"chunks">[] = await ctx.runQuery(internal.search.fts, { text: ftsText(queryText), ...scope });
  lists.push(ftsIds.map((id, i) => ({ key: id, score: 1 / (i + 1) })));

  const wanted = settings.embeddingModels.filter(isEmbeddingModel);
  let workerDown = false;
  await Promise.all(
    wanted.map(async (model) => {
      try {
        const { vectors } = await workerEmbed(model, [queryText], "query", MODELS[model], { timeoutMs: 30_000 });
        const ds = scope.datasetIds;
        const filter = ds ? (q: any) => (ds.length === 1 ? q.eq("datasetId", ds[0]) : q.or(...ds.map((d) => q.eq("datasetId", d)))) : undefined;
        const res = (await ctx.vectorSearch("chunks", MODEL_FIELDS[model].index as never, { vector: vectors[0]!, limit: 160, ...(filter ? { filter } : {}) } as never)) as { _id: Id<"chunks">; _score: number }[];
        lists.push(res.map((r) => ({ key: r._id, score: r._score })));
        used.push(model);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "unavailable" || code === "timeout") workerDown = true;
        else degraded.push(`model_unavailable:${model}`);
      }
    }),
  );
  if (workerDown) degraded.push("worker_down");
  if (wanted.length && used.length === 1) degraded.push("bm25_only");

  const fused = reciprocalRankFusion(lists);
  const rows: ChunkRow[] = await ctx.runQuery(internal.search.hydrate, { ids: fused.slice(0, 240).map((f) => f.key as Id<"chunks">), ...scope });
  const byId = new Map(rows.map((r) => [r.chunkId as string, r]));
  const visible = fused.filter((f) => byId.has(f.key) && byId.get(f.key)!.kind !== "heading");

  let reranked: Ranked[] | null = null;
  if (settings.rerank && !workerDown && visible.length > 1) {
    try {
      const window = visible.slice(0, RERANK_TOP);
      const scores = await workerRerank(DEFAULT_RERANKER, queryText, window.map((f) => {
        const r = byId.get(f.key)!;
        return { ref: f.key, text: r.sectionPath ? `${r.sectionPath}\n${r.text}` : r.text, title: r.title };
      }), { timeoutMs: 60_000 });
      reranked = window.map((f) => ({ key: f.key, score: scores.get(f.key) ?? 0 })).sort((x, y) => y.score - x.score);
      used.push(DEFAULT_RERANKER);
    } catch {
      degraded.push("no_reranker");
    }
  } else if (settings.rerank && workerDown) degraded.push("no_reranker");

  const scores = finalScores(visible, reranked);
  const order = reranked ? [...reranked.map((r) => r.key), ...visible.map((f) => f.key).filter((k) => !reranked!.some((r) => r.key === k))] : visible.map((f) => f.key);
  const limit = Math.min(Math.max(Math.floor(a.limit ?? 20), 1), 100);
  const forms = surfaceForms(queryText);
  // one hit per record: its best chunk
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (const key of order) {
    const r = byId.get(key)!;
    if (seen.has(r.recordId)) continue;
    seen.add(r.recordId);
    const { snippet, highlights } = buildSnippet(r.text, forms);
    hits.push({ recordId: r.recordId, datasetId: r.datasetId, datasetName: r.datasetName, title: r.title, snippet, highlights, score: Math.round((scores.get(key) ?? 0) * 1000) / 1000, chunkOrdinal: r.ordinal, page: r.page });
    if (hits.length >= limit) break;
  }
  return { hits, latencyMs: Date.now() - started, models: used, degraded: [...new Set(degraded)] };
}

export const runArgs = {
  q: v.string(),
  datasetIds: v.optional(v.union(v.array(v.id("datasets")), v.null())),
  labelIds: v.optional(v.union(v.array(v.id("labels")), v.null())),
  from: v.optional(v.union(v.number(), v.null())),
  to: v.optional(v.union(v.number(), v.null())),
  limit: v.optional(v.union(v.number(), v.null())),
};

export const run = action({ args: runArgs, handler: (ctx, a): Promise<SearchResult> => hybridSearch(ctx, a) });
