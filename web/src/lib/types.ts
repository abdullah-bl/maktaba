/*
 * Shapes from docs/CONTRACT.md v2 §1 and §3 (binding). All times are epoch ms, ids are strings.
 * The real backend and the mock (.mock/server.ts) return exactly these.
 */

export type Paged<T> = { items: T[]; nextCursor: string | null };

/* ---------------------------------------------------------------- sources */

export type SourceKind = "folder" | "upload" | "url" | "rest_api" | "sqlite" | "postgres";
export type SourceStatus = "idle" | "syncing" | "error";

export type TableSpec = { name: string; query?: string; idColumn: string; updatedColumn?: string };
export type Pagination = {
  type: "none" | "page" | "offset" | "cursor" | "link_header";
  param?: string;
  sizeParam?: string;
  size?: number;
  cursorPath?: string;
};

export type FolderConfig = { path: string; recursive: boolean; extensions?: string[] };
export type UploadConfig = Record<string, never>;
export type UrlConfig = { urls: string[] };
export type RestConfig = {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  itemsPath: string;
  idField: string;
  pagination: Pagination;
  maxPages?: number;
  incrementalField?: string;
  incrementalParam?: string;
};
export type SqliteConfig = { path: string; tables: TableSpec[] };
export type PostgresConfig = { tables: TableSpec[] };
export type SourceConfig = FolderConfig | UploadConfig | UrlConfig | RestConfig | SqliteConfig | PostgresConfig;

export type Schedule = { everyMinutes: number } | null;

export type Source = {
  id: string;
  name: string;
  kind: SourceKind;
  config: SourceConfig;
  secretRef: string | null;
  schedule: Schedule;
  enabled: boolean;
  status: SourceStatus;
  lastSyncAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type RunStatus = "running" | "ok" | "error" | "cancelled";
export type RunCounts = { seen: number; added: number; updated: number; unchanged: number; removed: number; failed: number };
export type SyncRun = {
  id: string;
  sourceId: string;
  trigger: "schedule" | "manual" | "mcp";
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  counts: RunCounts;
  error: string | null;
  log: string[];
};

export type SourceSummary = Source & {
  datasetCount: number;
  recordCount: number;
  lastRun: SyncRun | null;
  nextRunAt: number | null;
};
export type SourceDetail = SourceSummary & { datasets: DatasetSummary[] };

export type TestResult = {
  ok: boolean;
  error: string | null;
  datasets: { key: string; name: string; fields: Field[]; sample: Record<string, unknown>[]; estimatedCount: number | null }[];
};

/* --------------------------------------------------------------- datasets */

export type FieldType = "string" | "text" | "number" | "boolean" | "date" | "json";
export type FieldRole = "id" | "title" | "text" | "date" | "category" | null;
export type Field = {
  name: string;
  type: FieldType;
  nullable: boolean;
  distinctCount: number | null;
  samples: string[];
  role: FieldRole;
};
export type Mapping = { idField: string | null; titleField: string | null; textFields: string[]; dateField: string | null };

export type LabelCount = { id: string; name: string; count: number };

export type Dataset = {
  id: string;
  sourceId: string;
  key: string;
  name: string;
  description: string | null;
  kind: "documents" | "table";
  schema: Field[];
  mapping: Mapping;
  embed: boolean;
  recordCount: number;
  embeddedCount: number;
  pendingCount: number;
  errorCount: number;
  cursor: string | null;
  lastSyncAt: number | null;
  createdAt: number;
  updatedAt: number;
};
export type DatasetSummary = Dataset & { sourceName: string; sourceKind: SourceKind; topLabels: LabelCount[] };

export type LinkKind = "field" | "entity" | "semantic";
export type DatasetLink = {
  id?: string;
  fromDatasetId: string;
  toDatasetId: string;
  kind: LinkKind;
  fromField: string | null;
  toField: string | null;
  score: number;
  count: number;
  updatedAt: number;
};
export type DatasetDetail = DatasetSummary & { links: DatasetLink[] };

export type WhereOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "in";
export type Where = Record<string, unknown | { op: WhereOp; value: unknown }>;

/* ---------------------------------------------------------------- records */

export type RecordStatus = "pending" | "processing" | "ready" | "error" | "skipped";

export type RecordSummary = {
  id: string;
  datasetId: string;
  title: string;
  date: number | null;
  status: RecordStatus;
  snippet: string;
  fields: Record<string, unknown>;
  labels: string[];
};

export type LakeRecord = {
  id: string;
  datasetId: string;
  sourceId: string;
  externalId: string;
  contentHash: string;
  title: string;
  fields: Record<string, unknown>;
  text: string;
  date: number | null;
  status: RecordStatus;
  stage: string | null;
  error: string | null;
  chunkCount: number;
  storageId: string | null;
  mimeType: string | null;
  filename: string | null;
  pageCount: number | null;
  language: "ar" | "en" | "mixed" | null;
  removedAt: number | null;
  createdAt: number;
  updatedAt: number;
  indexedAt: number | null;
};
export type RecordLabel = { id: string; labelId: string; name: string; score: number; origin: "auto" | "user"; status: "suggested" | "accepted" | "rejected" };
export type RecordDetail = LakeRecord & {
  datasetName: string;
  sourceName: string;
  labels: RecordLabel[];
  entities: { id: string; name: string; type: string }[];
  linkCount: number;
  fileUrl: string | null;
};
export type RecordChunk = { ordinal: number; text: string; page: number | null; sectionPath: string | null };
export type RecordRead = { recordId: string; title: string; chunks: RecordChunk[]; total: number };
export type Related = { items: { record: RecordSummary; kind: string; score: number; why: string | null }[] };

/* ----------------------------------------------------------------- search */

export type SearchHit = {
  recordId: string;
  datasetId: string;
  datasetName: string;
  title: string;
  snippet: string;
  highlights: [number, number][];
  score: number;
  chunkOrdinal: number | null;
  page: number | null;
};
export type SearchResponse = { hits: SearchHit[]; latencyMs: number; models: string[]; degraded: string[] };

/* ----------------------------------------------------------------- labels */

export type Label = {
  id: string;
  name: string;
  parentId: string | null;
  description: string | null;
  origin: "user" | "auto";
  acceptedCount: number;
  suggestedCount: number;
};

/* -------------------------------------------------------------- overview */

export type Totals = { sources: number; datasets: number; records: number; chunks: number; embedded: number; pending: number; errors: number; labels: number };
export type Overview = {
  totals: Totals;
  sources: SourceSummary[];
  datasets: DatasetSummary[];
  datasetLinks: DatasetLink[];
  labels: LabelCount[];
  recentRuns: SyncRun[];
};

/* ----------------------------------------------------------------- system */

export type SystemStatus = {
  worker: { ok: boolean; models: string[]; error: string | null };
  llm: { ok: boolean; model: string | null; error: string | null };
  queues: { sync: { pending: number; running: number }; process: { pending: number; running: number } };
  mcp: { url: string; stdio: string };
  version: string;
};

export type Settings = {
  embeddingModels: string[];
  rerank: boolean;
  semanticLinkThreshold: number;
  labelThreshold: number;
  llmModel: string | null;
};

/** One MCP tool as `tools/list` returns it. */
export type McpTool = { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string } };
