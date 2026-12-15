// Shared types for the Maktaba backend (docs/CONTRACT.md §2) and the error helpers
// every module throws. Nothing here touches ctx: these are plain values so the
// same code runs in functions, MCP tools and tests.
import { OneBaseError } from "onebase/values";

export type Role = "owner" | "member";
export type DocStatus = "queued" | "parsing" | "chunking" | "embedding" | "ready" | "error";
export type EnrichStatus = "pending" | "running" | "done" | "skipped" | "error";
export type LinkStatus = "pending" | "running" | "done" | "error";
export type MessageStatus = "running" | "done" | "error" | "cancelled";
export type ReportStatus = "queued" | "running" | "ready" | "error" | "cancelled";

/** Tools the Ask agent may call. Same names as the MCP tools (AGENT_LAYER §2). */
export type ToolName = "search_library" | "read_document" | "list_documents" | "get_document" | "get_document_links";

export type DocSummary = {
  id: string;
  title: string;
  status: DocStatus;
  sourceKind: string;
  kind: string;
  language: string | null;
  pageCount: number | null;
  wordCount: number | null;
  chunkCount: number;
  linkCount: number;
  collectionId: string | null;
  collectionName: string | null;
  summary: string | null;
  filename: string | null;
  url: string | null;
  ownerName: string;
  error: string | null;
  duplicateOf: string | null;
  enrichStatus: EnrichStatus;
  linkStatus: LinkStatus;
  folderState: "present" | "changed" | "removed" | null;
  createdAt: number;
  updatedAt: number;
  indexedAt: number | null;
};

export type DocDetail = DocSummary & {
  keyPoints: string[];
  keywords: string[];
  questions: string[];
  authors: string[];
  tags: string[];
  visibility: "shared" | "private";
  folderPath: string | null;
  warnings: string[];
  sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[];
  figures: { index: number; page: number | null; caption: string | null; url: string }[];
  tables: { index: number; page: number | null; caption: string | null }[];
  cardUrl: string | null;
  downloadUrl: string | null;
  bodyUrl: string | null;
  links: { docId: string; title: string; kind: string; score: number; why: string | null }[];
};

/** One retrieved chunk inside a search response. `ref` is the display form "R1". */
export type Hit = {
  ref: string;
  chunkId: string;
  docId: string;
  title: string;
  snippet: string;
  highlights: [number, number][];
  page: number | null;
  sectionPath: string | null;
  kind: string;
  score: number;
  collectionId: string | null;
  collectionName: string | null;
};

/** Registry entry: the chunks a message/report may cite. `ref` is the number after "R". */
export type Ref = {
  n: number;
  chunkId: string;
  docId: string;
  chunkOrdinal: number;
  page: number | null;
  collectionNames: string[];
  score: number;
  models: string[];
};

export type SearchResponse = {
  queryId: string;
  query: string;
  lang: string;
  hits: Hit[];
  documents: { docId: string; title: string; hits: number; bestScore: number }[];
  total: number;
  tookMs: number;
  models: Record<string, { ok: boolean; candidates: number; ms: number }>;
  reranked: boolean;
  degraded: string[];
};

/** A registry entry as stored on a message: `ref` is the display form "R1". */
export type RefView = { ref: string; chunkId: string; docId: string; title: string; snippet: string; page: number | null; sectionPath: string | null };

export type Step = { tool: ToolName; label: string; detail?: string; at: number };

export type Message = {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  status: MessageStatus;
  partial: string | null;
  steps: Step[];
  refs: RefView[];
  citations: { ref: string; chunkId: string; docId: string; title: string; page: number | null; sectionPath: string | null }[];
  model: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: number;
};

export type Citation = Message["citations"][number];

export type Report = {
  id: string;
  title: string;
  topic: string;
  scope: { collectionId: string | null; docIds: string[] | null; label: string };
  status: ReportStatus;
  stage: string;
  stageDetail: string;
  outline: { heading: string }[];
  sectionsProgress: { heading: string; status: "pending" | "writing" | "done" }[];
  contentMd: string;
  sources: Ref[];
  related: { docId: string; title: string }[];
  wordCount: number;
  model: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export type GraphNode = { docId: string; title: string; status: DocStatus; collectionId: string | null; degree: number; summary: string | null };
export type GraphEdge = { linkId: string | null; fromId: string; toId: string; kind: string; score: number; why: string | null };
export type Graph = { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean };

export type LlmModel = { id: string; label: string };
export type LlmProvider = { id: string; label: string; baseUrl: string; apiKey: string; models: LlmModel[] };

export type Settings = {
  activeEmbedModels: string[];      // worker model ids from MODEL_IDS
  rerankerEnabled: boolean;
  rerankerId: string | null;
  linksMinSemantic: number;
  llmProviderId: string;
  llmModel: string;
  llmProviders: LlmProvider[];
  signUpOpen: boolean;
  allowPrivateUrls: boolean;
  defaultCollectionId: string | null;
};

export type WatchedFolder = {
  path: string;
  enabled: boolean;
  recursive: boolean;
  lastScanAt: number | null;
  addedCount: number;
  updatedAt: number;
};

export type Health = {
  ok: boolean;
  worker: { ok: boolean; version: string | null; models: Record<string, boolean>; ms: number };
  llm: { ok: boolean; model: string | null; ms: number };
  counts: { documents: number; ready: number; processing: number; failed: number; chunks: number; conversations: number; reports: number };
  queue: { pending: number; running: number };
};

export type WorkerHealth = { ok: boolean; version: string | null; models: Record<string, boolean>; ms: number };
export type WorkerConfig = {
  embedModels?: { id: string; label?: string; dimensions?: number; maxTokens?: number; loaded?: boolean }[];
  rerankers?: { id: string; label?: string; loaded?: boolean }[];
  ner?: { id: string | null; loaded?: boolean } | null;
  parse?: { doclingVersion?: string; ocrEngines?: string[]; maxSyncBytes?: number };
  limits?: { maxTextsPerEmbed?: number };
};

export type ParseJob = { jobId: string };

export type ParsedFigure = { index: number; type: string; page: number | null; caption: string | null; width?: number | null; height?: number | null; data?: string; mimeType?: string };
export type ParsedTable = { index: number; page: number | null; caption: string | null };

/** What POST /v1/parse returns (docs/WORKER_API.md §2). */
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
  figures: ParsedFigure[];
  tables: (ParsedTable & { markdown?: string; chunkOrdinal?: number })[];
  warnings: string[];
  meta?: Record<string, unknown> | null;
};

export type Reading = {
  documentId: string;
  title: string;
  language: string | null;
  markdown: string | null;
  sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[];
  chunks: { id: string; ordinal: number; text: string; page: number | null; sectionPath: string | null; kind: string }[];
  figures: { index: number; page: number | null; caption: string | null; url: string }[];
  tables: { index: number; page: number | null; caption: string | null }[];
  nextPageToken: string | null;
};

export const AR = {
  notFound: "العنصر غير موجود.",
  forbidden: "ليس لديك صلاحية للوصول إلى هذا العنصر.",
  badRequest: "طلب غير صالح.",
  unavailable: "الخدمة غير متاحة حالياً.",
  conflict: "تعارض مع بيانات موجودة.",
} as const;

export type ErrorCode = "not_found" | "forbidden" | "bad_request" | "unavailable" | "conflict";

const DEFAULT_MESSAGE: Record<ErrorCode, string> = {
  not_found: AR.notFound,
  forbidden: AR.forbidden,
  bad_request: AR.badRequest,
  unavailable: AR.unavailable,
  conflict: AR.conflict,
};

/** Throw a contract-shaped error: the client sees `errorData = { code, message }`. */
export function fail(code: ErrorCode, message: string = DEFAULT_MESSAGE[code]): never {
  throw new OneBaseError({ code, message });
}

export function notFound(message: string = AR.notFound): never {
  fail("not_found", message);
}
export function forbidden(message: string = AR.forbidden): never {
  fail("forbidden", message);
}
export function badRequest(message: string): never {
  fail("bad_request", message);
}
export function unavailable(message: string): never {
  fail("unavailable", message);
}

/** Reject when the signed-in user may not touch `ownerId`. */
export function requireOwner(ownerId: string, userId: string): void {
  if (ownerId !== userId) forbidden();
}

/** Role check for owner-only functions (settings.update, …). */
export function requireRole(role: Role | undefined, wanted: Role): void {
  if (role !== wanted) forbidden();
}
