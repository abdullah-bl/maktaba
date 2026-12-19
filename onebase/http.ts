// HTTP routes: the MCP endpoint at /mcp (CONTRACT §0, §4) and /lake/health.
// MCP tools call the same public functions the UI calls.
import { httpRouter } from "onebase/server";
import { api, internal } from "./_generated/api";
import type { Id, TableNames } from "./_generated/dataModel";
import { type ActionCtx, httpAction } from "./_generated/server";
import { handleMessage, originAllowed, type ToolRunner } from "./lib/mcp";

const http = httpRouter();

const s = (x: unknown): string | undefined => (typeof x === "string" && x ? x : undefined);
const n = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() && Number.isFinite(Number(x)) ? Number(x) : undefined);
const ids = <T extends TableNames>(x: unknown): Id<T>[] | undefined => (Array.isArray(x) ? (x.filter((y) => typeof y === "string") as Id<T>[]) : typeof x === "string" && x ? [x as Id<T>] : undefined);

function runner(ctx: ActionCtx): ToolRunner {
  return async (name, a) => {
    switch (name) {
      case "describe_lake": {
        const o = await ctx.runQuery(api.lake.overview, {});
        const byId = new Map(o.datasets.map((d) => [d.id as string, d.name]));
        return {
          totals: o.totals,
          sources: o.sources.map((x) => ({ id: x.id, name: x.name, kind: x.kind, status: x.status, enabled: x.enabled, schedule: x.schedule, lastSyncAt: x.lastSyncAt, lastError: x.lastError, nextRunAt: x.nextRunAt, datasetCount: x.datasetCount, recordCount: x.recordCount })),
          datasets: o.datasets.map((d) => ({
            id: d.id,
            name: d.name,
            key: d.key,
            description: d.description,
            source: d.sourceName,
            kind: d.kind,
            records: d.recordCount,
            embedded: d.embeddedCount,
            pending: d.pendingCount,
            errors: d.errorCount,
            lastSyncAt: d.lastSyncAt,
            mapping: d.mapping,
            fields: d.schema.map((f) => `${f.name}:${f.type}${f.role ? `(${f.role})` : ""}`),
            topLabels: d.topLabels.map((l) => l.name),
          })),
          datasetLinks: o.datasetLinks.map((l) => ({ from: byId.get(l.fromDatasetId) ?? l.fromDatasetId, fromDatasetId: l.fromDatasetId, to: byId.get(l.toDatasetId) ?? l.toDatasetId, toDatasetId: l.toDatasetId, kind: l.kind, fromField: l.fromField, toField: l.toField, score: l.score, count: l.count })),
          labels: o.labels,
          recentRuns: o.recentRuns.slice(0, 5).map((r) => ({ sourceId: r.sourceId, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, counts: r.counts, error: r.error })),
          now: Date.now(),
        };
      }
      case "list_datasets":
        return { items: await ctx.runQuery(api.datasets.list, { sourceId: s(a.sourceId) as Id<"sources"> | undefined }) };
      case "get_dataset_schema": {
        const d = await ctx.runQuery(api.datasets.get, { id: s(a.datasetId) as Id<"datasets"> });
        return { id: d.id, name: d.name, description: d.description, kind: d.kind, source: d.sourceName, fields: d.schema, mapping: d.mapping, embed: d.embed, counts: { records: d.recordCount, embedded: d.embeddedCount, pending: d.pendingCount, errors: d.errorCount }, links: d.links, topLabels: d.topLabels };
      }
      case "search":
        return await ctx.runAction(api.search.run, { q: String(a.query), datasetIds: ids<"datasets">(a.datasetIds), labelIds: ids<"labels">(a.labelIds), from: n(a.from), to: n(a.to), limit: n(a.limit) });
      case "query_records": {
        const sort = a.sort && typeof a.sort === "object" ? (a.sort as { field: string; dir: "asc" | "desc" }) : undefined;
        return await ctx.runQuery(api.datasets.records, { id: s(a.datasetId) as Id<"datasets">, where: a.where && typeof a.where === "object" ? (a.where as Record<string, unknown>) : undefined, sort: sort ? { field: String(sort.field), dir: sort.dir === "desc" ? "desc" : "asc" } : undefined, limit: n(a.limit), cursor: s(a.cursor) });
      }
      case "get_record":
        return await ctx.runQuery(api.records.get, { id: s(a.recordId) as Id<"records"> });
      case "read_record":
        return await ctx.runQuery(api.records.read, { id: s(a.recordId) as Id<"records">, offset: n(a.offset), limit: n(a.limit) });
      case "get_related":
        return await ctx.runQuery(api.records.related, { id: s(a.recordId) as Id<"records">, limit: n(a.limit) });
      case "list_labels":
        return { items: await ctx.runQuery(api.labels.list, {}) };
      case "add_record": {
        const fields = a.fields && typeof a.fields === "object" && !Array.isArray(a.fields) ? (a.fields as Record<string, unknown>) : undefined;
        return await ctx.runMutation(internal.files.addAgentRecord, { sourceId: s(a.sourceId) as Id<"sources"> | undefined, title: String(a.title), text: String(a.text), fields });
      }
      case "label_record":
        await ctx.runMutation(api.labels.assign, { recordId: s(a.recordId) as Id<"records">, labelId: s(a.labelId) as Id<"labels"> });
        return { ok: true };
      case "sync_source":
        return await ctx.runMutation(internal.sources.syncFromMcp, { id: s(a.sourceId) as Id<"sources"> });
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  };
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

const mcp = httpAction(async (ctx, req) => {
  if (!originAllowed(req.headers.get("origin"))) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Origin not allowed: Maktaba's MCP endpoint accepts localhost only." } }), { status: 403, headers: JSON_HEADERS });
  }
  if (req.method === "GET" || req.method === "DELETE") return new Response("This MCP server does not open an SSE stream; POST JSON-RPC messages.", { status: 405, headers: { allow: "POST" } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }), { status: 400, headers: JSON_HEADERS });
  }
  const run = runner(ctx);
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(m, run)))).filter((x) => x !== null);
    return out.length ? new Response(JSON.stringify(out), { headers: JSON_HEADERS }) : new Response(null, { status: 202 });
  }
  const res = await handleMessage(body, run);
  if (res === null) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(res), { headers: JSON_HEADERS });
}, { expectedMs: 30_000 });

for (const method of ["POST", "GET", "DELETE"] as const) http.route({ path: "/mcp", method, handler: mcp });

http.route({
  path: "/lake/health",
  method: "GET",
  handler: httpAction(async (ctx) => Response.json({ ok: true, status: await ctx.runQuery(api.system.status, {}) })),
});

export default http;
