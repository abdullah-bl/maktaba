// The data map (CONTRACT §3 lake:overview): totals, sources, datasets, dataset links, labels, runs.
import { query, type QueryCtx } from "./_generated/server";
import { datasetLinkView, datasetSummary, runView, sourceSummary, topLabelsOf } from "./lib/db";

export async function buildOverview(ctx: QueryCtx) {
  const sources = [];
  for (const s of await ctx.db.query("sources").withIndex("by_createdAt").order("desc").collect()) sources.push(await sourceSummary(ctx, s));
  const datasets = [];
  for (const d of await ctx.db.query("datasets").collect()) datasets.push(await datasetSummary(ctx, d));
  const datasetLinks = (await ctx.db.query("datasetLinks").collect()).map(datasetLinkView);
  const labelRows = await ctx.db.query("labels").collect();
  const recentRuns = (await ctx.db.query("syncRuns").withIndex("by_startedAt").order("desc").take(10)).map(runView);
  return {
    totals: {
      sources: sources.length,
      datasets: datasets.length,
      records: datasets.reduce((n, d) => n + d.recordCount, 0),
      chunks: datasets.reduce((n, d) => n + (d.chunkCount ?? 0), 0),
      embedded: datasets.reduce((n, d) => n + d.embeddedCount, 0),
      pending: datasets.reduce((n, d) => n + d.pendingCount, 0),
      errors: datasets.reduce((n, d) => n + d.errorCount, 0),
      labels: labelRows.length,
    },
    sources,
    datasets,
    datasetLinks,
    labels: await topLabelsOf(ctx, null, 20),
    recentRuns,
  };
}

export const overview = query({ args: {}, handler: (ctx) => buildOverview(ctx) });
