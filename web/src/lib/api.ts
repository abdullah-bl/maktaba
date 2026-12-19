/*
 * api.ts — the one door between the app and the backend (docs/CONTRACT.md v2 §3).
 *
 * Every read and write the UI makes goes through this module; no other file calls fetch().
 * Maktaba is a single local deployment with no accounts (CONTRACT §0): no tokens, no sign-in.
 *
 * Transport (onebase client protocol):
 *   POST /api/query | /api/mutation | /api/action   { path: "ns:fn", args }
 *        → { status: "success", value } | { status: "error", errorMessage, errorData: { code, message } }
 * MCP (CONTRACT §0, §4): JSON-RPC 2.0 at /mcp on the same origin, used here only to list tools.
 */
import type {
  DatasetDetail,
  DatasetSummary,
  Field,
  Label,
  Mapping,
  McpTool,
  Overview,
  Paged,
  RecordDetail,
  RecordRead,
  RecordSummary,
  Related,
  Schedule,
  SearchResponse,
  Settings,
  SourceConfig,
  SourceDetail,
  SourceKind,
  SourceSummary,
  SyncRun,
  SystemStatus,
  TestResult,
  Where,
} from "./types";

export class ApiError extends Error {
  code: string | null;
  data: unknown;
  constructor(message: string, code: string | null = null, data: unknown = null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.data = data;
  }
}

/** True when the error means "the backend could not be reached", for the offline state. */
export function isNetworkError(e: unknown): boolean {
  return e instanceof ApiError && e.code === "network";
}

/* ------------------------------------------------------------------ transport */

type Method = "query" | "mutation" | "action";

async function send(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  try {
    return await fetch(url, { ...init, headers });
  } catch {
    throw new ApiError("تعذّر الوصول إلى الخادم المحلي. تأكد أنه يعمل ثم أعد المحاولة.", "network");
  }
}

async function call<T>(method: Method, path: string, args: object = {}): Promise<T> {
  const res = await send(`/api/${method}`, { method: "POST", body: JSON.stringify({ path, args }) });
  if (res.status >= 502 && res.status <= 504) throw new ApiError("تعذّر الوصول إلى الخادم المحلي. تأكد أنه يعمل ثم أعد المحاولة.", "network");
  const body = (await res.json().catch(() => null)) as
    | { status: "success"; value: T }
    | { status: "error"; errorMessage?: string; errorData?: { code?: string; message?: string } | null }
    | null;
  if (!body || body.status !== "success") {
    const data = body && "errorData" in body ? body.errorData : null;
    throw new ApiError(data?.message ?? body?.errorMessage ?? "حدث خطأ غير متوقع.", data?.code ?? "unknown", data);
  }
  return body.value;
}

const q = <T>(path: string, args: object = {}) => call<T>("query", path, args);
const m = <T>(path: string, args: object = {}) => call<T>("mutation", path, args);
const a = <T>(path: string, args: object = {}) => call<T>("action", path, args);

/* -------------------------------------------------------------------- the api */

export type SourceInput = { name: string; kind: SourceKind; config: SourceConfig; secretRef?: string | null; schedule?: Schedule };
export type RecordsQuery = { id: string; where?: Where; sort?: { field: string; dir: "asc" | "desc" }; limit?: number; cursor?: string | null };
export type SearchQuery = { q: string; datasetIds?: string[]; labelIds?: string[]; from?: number; to?: number; limit?: number };

export const api = {
  lake: {
    overview: () => q<Overview>("lake:overview"),
  },

  sources: {
    list: () => q<SourceSummary[]>("sources:list"),
    get: (id: string) => q<SourceDetail>("sources:get", { id }),
    create: (s: SourceInput) => m<{ id: string }>("sources:create", s),
    update: (s: { id: string; name?: string; config?: SourceConfig; secretRef?: string | null; schedule?: Schedule; enabled?: boolean }) =>
      m<null>("sources:update", s),
    remove: (id: string) => m<null>("sources:remove", { id }),
    test: (s: { kind: SourceKind; config: SourceConfig; secretRef?: string | null }) => a<TestResult>("sources:test", s),
    sync: (id: string) => m<{ runId: string }>("sources:sync", { id }),
    cancel: (id: string) => m<null>("sources:cancel", { id }),
    runs: (id: string, limit = 20) => q<SyncRun[]>("sources:runs", { id, limit }),
    run: (runId: string) => q<SyncRun>("sources:run", { runId }),
    secrets: () => q<{ names: string[] }>("sources:secrets"),
  },

  datasets: {
    list: (sourceId?: string) => q<DatasetSummary[]>("datasets:list", sourceId ? { sourceId } : {}),
    get: (id: string) => q<DatasetDetail>("datasets:get", { id }),
    update: (d: { id: string; name?: string; description?: string | null; mapping?: Mapping; embed?: boolean; fieldRoles?: Record<string, Field["role"]> }) =>
      m<null>("datasets:update", d),
    records: (r: RecordsQuery) => q<Paged<RecordSummary>>("datasets:records", { limit: 50, ...r }),
  },

  records: {
    get: (id: string) => q<RecordDetail>("records:get", { id }),
    read: (id: string, offset = 0, limit = 40) => q<RecordRead>("records:read", { id, offset, limit }),
    related: (id: string, limit = 12) => q<Related>("records:related", { id, limit }),
  },

  files: {
    /** Upload a file into an `upload` source: signed URL → bytes → record. */
    upload: async (sourceId: string, file: File) => {
      const url = await m<string>("files:generateUploadUrl");
      const res = await send(url, { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } });
      const body = (await res.json().catch(() => null)) as { storageId?: string } | null;
      if (!res.ok || !body?.storageId) throw new ApiError("رفض الخادم الملف المرفوع.", "upload");
      return m<{ recordId: string }>("files:add", { sourceId, storageId: body.storageId, filename: file.name, mimeType: file.type || "application/octet-stream" });
    },
    addText: (t: { sourceId: string; title: string; text: string; fields?: Record<string, unknown> }) => m<{ recordId: string }>("files:addText", t),
  },

  search: {
    run: (s: SearchQuery) => a<SearchResponse>("search:run", { limit: 20, ...s }),
  },

  labels: {
    list: () => q<Label[]>("labels:list"),
    create: (l: { name: string; parentId?: string | null; description?: string | null }) => m<{ id: string }>("labels:create", l),
    update: (l: { id: string; name?: string; parentId?: string | null; description?: string | null }) => m<null>("labels:update", l),
    remove: (id: string) => m<null>("labels:remove", { id }),
    review: (recordLabelId: string, accept: boolean) => m<null>("labels:review", { recordLabelId, accept }),
    assign: (recordId: string, labelId: string) => m<null>("labels:assign", { recordId, labelId }),
    suggestTaxonomy: (datasetId: string) => a<{ suggestions: { name: string; description: string }[] }>("labels:suggestTaxonomy", { datasetId }),
    reclassify: (datasetId?: string) => m<null>("labels:reclassify", datasetId ? { datasetId } : {}),
  },

  system: {
    status: () => q<SystemStatus>("system:status"),
  },

  settings: {
    get: () => q<Settings>("settings:get"),
    set: (patch: Partial<Settings>) => m<null>("settings:set", patch),
  },

  mcp: {
    /** Lists the tools the MCP endpoint serves (same origin, /mcp). Proves the endpoint is alive. */
    tools: async (): Promise<McpTool[]> => {
      const res = await send("/mcp", {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      if (!res.ok) throw new ApiError(`رد خادم MCP بالرمز ${res.status}.`, "mcp");
      const text = await res.text();
      // Plain JSON, or a single SSE "data:" frame.
      const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "");
      const body = JSON.parse(json) as { result?: { tools?: McpTool[] }; error?: { message?: string } };
      if (!body.result?.tools) throw new ApiError(body.error?.message ?? "لم يُرجع خادم MCP قائمة الأدوات.", "mcp");
      return body.result.tools;
    },
  },
};

export type Api = typeof api;
