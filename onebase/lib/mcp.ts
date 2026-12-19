// Maktaba's MCP server (CONTRACT §0, §4): JSON-RPC 2.0 over MCP streamable HTTP, protocol
// 2025-06-18, plain JSON responses. No auth: the server listens on 127.0.0.1 only, and requests
// with a non-localhost Origin are refused (DNS-rebinding guard). The tool bodies live in
// onebase/http.ts, which calls the same public functions the UI calls.

export const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
export const SERVER_INFO = { name: "maktaba", title: "Maktaba — local data lake", version: "2.0.0" };

export const INSTRUCTIONS = [
  "Maktaba (مكتبة) is a LOCAL, Arabic-first data lake on this machine: files, web pages, REST APIs and databases synced into datasets of records, with embeddings, labels and links between datasets.",
  "How to use it:",
  "1. Call describe_lake first: it lists sources, datasets (with schema summaries), how datasets link to each other, top labels, totals and freshness.",
  "2. Use search for meaning (hybrid semantic + Arabic full-text search over every record). Use query_records for exact field filters and sorting on one dataset (see get_dataset_schema for field names and types).",
  "3. Read full content with read_record (chunks, paged) and details with get_record. Follow get_related to move across datasets (field joins such as orders.customer_id → customers.id, shared entities, semantic neighbours).",
  "4. Cite every fact as [record:<id>] together with the dataset name, e.g. «… [record:abc123] (orders)». Never invent data: if Maktaba has no record for it, say so.",
  "5. add_record saves a note or finding back into the lake; label_record assigns a label; sync_source refreshes a source.",
  "Text is mostly Arabic: search with Arabic terms when the data is Arabic.",
].join("\n");

type Json = Record<string, unknown>;
const obj = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string): Json => ({ type: "string", description });
const num = (description: string): Json => ({ type: "number", description });
const strs = (description: string): Json => ({ type: "array", items: { type: "string" }, description });

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export type ToolDef = { name: string; title: string; description: string; inputSchema: Json; annotations: Json };

export const TOOLS: ToolDef[] = [
  { name: "describe_lake", title: "Describe the lake", description: "Overview of the whole lake: sources, datasets with schema summary, dataset links, top labels, totals and freshness. Call this first.", inputSchema: obj({}), annotations: { title: "Describe the lake", ...READ } },
  { name: "list_datasets", title: "List datasets", description: "Dataset summaries (counts, mapping, top labels), optionally for one source.", inputSchema: obj({ sourceId: str("Only datasets of this source") }), annotations: { title: "List datasets", ...READ } },
  { name: "get_dataset_schema", title: "Dataset schema", description: "Fields of one dataset: names, types, roles, samples, plus mapping, counts and links to other datasets. Use before query_records.", inputSchema: obj({ datasetId: str("Dataset id") }, ["datasetId"]), annotations: { title: "Dataset schema", ...READ } },
  {
    name: "search",
    title: "Search",
    description: "Hybrid semantic + full-text search (Arabic-aware) across records. Returns the best chunk per record with snippet, dataset and score.",
    inputSchema: obj({ query: str("What to look for, in natural language (Arabic or English)"), datasetIds: strs("Limit to these datasets"), labelIds: strs("Limit to records with these labels"), from: num("Record date ≥ (epoch ms)"), to: num("Record date ≤ (epoch ms)"), limit: num("Max hits (default 20, max 100)") }, ["query"]),
    annotations: { title: "Search", ...READ },
  },
  {
    name: "query_records",
    title: "Query records",
    description: 'Exact filters and sorting on one dataset\'s fields. where: {"city": "الرياض", "total": {"op": "gt", "value": 100}}; ops eq ne gt gte lt lte contains in; also "status" and "labelId". Paged with cursor.',
    inputSchema: obj({
      datasetId: str("Dataset id"),
      where: { type: "object", description: "Field filters: value (equals) or {op, value}", additionalProperties: true },
      sort: obj({ field: str("Field name"), dir: { type: "string", enum: ["asc", "desc"] } }, ["field", "dir"]),
      limit: num("Page size (default 50, max 200)"),
      cursor: str("nextCursor from the previous page"),
    }, ["datasetId"]),
    annotations: { title: "Query records", ...READ },
  },
  { name: "get_record", title: "Get record", description: "One record: all fields, labels, entities, link count, dataset and source names.", inputSchema: obj({ recordId: str("Record id") }, ["recordId"]), annotations: { title: "Get record", ...READ } },
  { name: "read_record", title: "Read record", description: "The record's text as ordered chunks (paged). Use for documents and long text.", inputSchema: obj({ recordId: str("Record id"), offset: num("First chunk (default 0)"), limit: num("Chunks to return (default 20, max 100)") }, ["recordId"]), annotations: { title: "Read record", ...READ } },
  { name: "get_related", title: "Related records", description: "Records related to one record: field joins across datasets, shared entities, semantic neighbours, manual links — with why.", inputSchema: obj({ recordId: str("Record id"), limit: num("Max (default 20)") }, ["recordId"]), annotations: { title: "Related records", ...READ } },
  { name: "list_labels", title: "List labels", description: "The label taxonomy with accepted and suggested counts.", inputSchema: obj({}), annotations: { title: "List labels", ...READ } },
  {
    name: "add_record",
    title: "Add record",
    description: "Save a note, finding or summary into the lake as a text record (indexed and searchable). Without sourceId it goes to the upload source «ملاحظات الوكلاء».",
    inputSchema: obj({ sourceId: str("An upload source id (optional)"), title: str("Title"), text: str("Text (Markdown is fine)"), fields: { type: "object", description: "Extra fields to store", additionalProperties: true } }, ["title", "text"]),
    annotations: { title: "Add record", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  { name: "label_record", title: "Label record", description: "Assign a label to a record (as an accepted, user-origin label).", inputSchema: obj({ recordId: str("Record id"), labelId: str("Label id (see list_labels)") }, ["recordId", "labelId"]), annotations: { title: "Label record", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: "sync_source", title: "Sync source", description: "Start a sync of one source now (reads its database/API/folder again). Returns the run id; progress via describe_lake.", inputSchema: obj({ sourceId: str("Source id") }, ["sourceId"]), annotations: { title: "Sync source", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
];

export const PROMPTS = [{ name: "how_to_use_maktaba", title: "How to use Maktaba", description: "Guidance for agents: what Maktaba is, which tool to use when, and how to cite records." }];

export type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<unknown>;

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json };

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/** Errors thrown by functions carry `data = { code, message }` (OneBaseError). */
export function errorMessage(e: unknown): string {
  const d = (e as { data?: { message?: unknown } })?.data;
  if (d && typeof d.message === "string") return d.message;
  return e instanceof Error ? e.message : String(e);
}

/** Handle one JSON-RPC message. Returns null for notifications and responses (HTTP 202). */
export async function handleMessage(msg: unknown, run: ToolRunner): Promise<Json | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return rpcError(null, -32600, "Invalid Request");
  const m = msg as RpcRequest;
  if (m.method === undefined) return null; // a response from the client
  const isNotification = m.id === undefined;
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return isNotification ? null : rpcError(m.id, -32600, "Invalid Request");
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, …
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const params = (m.params ?? {}) as Json;
  switch (m.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
      return ok({
        protocolVersion: SUPPORTED.has(asked) ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "prompts/list":
      return ok({ prompts: PROMPTS });
    case "prompts/get": {
      if (params.name !== "how_to_use_maktaba") return rpcError(m.id, -32602, `Unknown prompt: ${String(params.name)}`);
      return ok({ description: PROMPTS[0]!.description, messages: [{ role: "user", content: { type: "text", text: INSTRUCTIONS } }] });
    }
    case "resources/list":
      return ok({ resources: [] });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(m.id, -32602, `Unknown tool: ${name}`);
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const missing = ((tool.inputSchema.required as string[]) ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
      if (missing.length) return ok({ content: [{ type: "text", text: `Missing argument(s): ${missing.join(", ")}` }], isError: true });
      try {
        const value = await run(name, args);
        const structured = value && typeof value === "object" && !Array.isArray(value) ? value : { result: value };
        return ok({ content: [{ type: "text", text: JSON.stringify(value, null, 1) }], structuredContent: structured });
      } catch (e) {
        return ok({ content: [{ type: "text", text: `Error: ${errorMessage(e)}` }], isError: true });
      }
    }
    default:
      return rpcError(m.id, -32601, `Method not found: ${m.method}`);
  }
}

/** Localhost origins only (or no Origin header at all, as CLI agents send). */
export function originAllowed(origin: string | null): boolean {
  if (!origin) return true;
  try {
    const h = new URL(origin).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".localhost");
  } catch {
    return false;
  }
}
