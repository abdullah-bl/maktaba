// Shared types (docs/CONTRACT.md v2) and the error helpers every module throws.
// Plain values only: the same code runs in functions, MCP tools and tests.
import { OneBaseError } from "onebase/values";

export type SourceKind = "folder" | "upload" | "url" | "rest_api" | "sqlite" | "postgres";
export const SOURCE_KINDS: SourceKind[] = ["folder", "upload", "url", "rest_api", "sqlite", "postgres"];
export type FieldType = "string" | "text" | "number" | "boolean" | "date" | "json";
export type FieldRole = "id" | "title" | "text" | "date" | "category" | null;
export type Field = { name: string; type: FieldType; nullable: boolean; distinctCount: number | null; samples: string[]; role: FieldRole };
export type Mapping = { idField: string | null; titleField: string | null; textFields: string[]; dateField: string | null };
export type RecordStatus = "pending" | "processing" | "ready" | "error" | "skipped";
export type Counts = { seen: number; added: number; updated: number; unchanged: number; removed: number; failed: number };
export const ZERO_COUNTS: Counts = { seen: 0, added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0 };

export type TableSpec = { name: string; query?: string; idColumn: string; updatedColumn?: string };

export type SyncRun = {
  id: string;
  sourceId: string;
  trigger: "schedule" | "manual" | "mcp";
  status: "running" | "ok" | "error" | "cancelled";
  startedAt: number;
  finishedAt: number | null;
  counts: Counts;
  error: string | null;
  log: string[];
};

export type DatasetLink = {
  id: string;
  fromDatasetId: string;
  toDatasetId: string;
  kind: "field" | "entity" | "semantic";
  fromField: string | null;
  toField: string | null;
  score: number;
  count: number;
  updatedAt: number;
};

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

export type LlmModel = { id: string; label: string };
export type LlmProvider = { id: string; label: string; baseUrl: string; apiKey: string; models: LlmModel[] };

/** Stored settings (CONTRACT §3 settings:get), merged over env defaults. */
export type Settings = {
  embeddingModels: string[];
  rerank: boolean;
  semanticLinkThreshold: number;
  labelThreshold: number;
  llmModel: string | null;
};

export type WorkerHealth = { ok: boolean; version: string | null; models: Record<string, boolean>; ms: number };
export type WorkerConfig = {
  embedModels?: { id: string; label?: string; dimensions?: number; maxTokens?: number; loaded?: boolean }[];
  rerankers?: { id: string; label?: string; loaded?: boolean }[];
  parse?: { doclingVersion?: string; ocrEngines?: string[]; maxSyncBytes?: number };
  limits?: { maxTextsPerEmbed?: number };
};

/** What POST /v1/parse returns (docs/WORKER_API.md §1). */
export type ParseResult = {
  title: string | null;
  language: string | null;
  kind: string | null;
  arRatio?: number | null;
  pageCount: number | null;
  wordCount: number | null;
  markdown: string | null;
  sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[];
  chunks: { ordinal: number; text: string; page: number | null; sectionPath: string | null; kind: string; tokens?: number }[];
  figures: unknown[];
  tables: unknown[];
  warnings: string[];
  meta?: Record<string, unknown> | null;
};

export type ErrorCode = "not_found" | "bad_request" | "unavailable" | "conflict";

const DEFAULT_MESSAGE: Record<ErrorCode, string> = {
  not_found: "العنصر غير موجود.",
  bad_request: "طلب غير صالح.",
  unavailable: "الخدمة غير متاحة حالياً.",
  conflict: "تعارض مع بيانات موجودة.",
};

/** Throw a contract-shaped error: the client sees `errorData = { code, message }`. */
export function fail(code: ErrorCode, message: string = DEFAULT_MESSAGE[code]): never {
  throw new OneBaseError({ code, message });
}
export function notFound(message: string = DEFAULT_MESSAGE.not_found): never {
  fail("not_found", message);
}
export function badRequest(message: string): never {
  fail("bad_request", message);
}
export function unavailable(message: string): never {
  fail("unavailable", message);
}
