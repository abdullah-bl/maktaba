// Types transcribed from docs/CONTRACT.md §2. The frontend never sees any other shape:
// every value crosses the app boundary in web/src/lib/api.ts.

export type DocStatus = "queued" | "parsing" | "chunking" | "embedding" | "ready" | "error";
export type EnrichStatus = "pending" | "running" | "done" | "skipped" | "error";
export type LinkStatus = "pending" | "running" | "done" | "error";
export type SourceKind = "file" | "folder" | "url" | "text" | "mcp";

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

export type Hit = {
  ref: string;
  chunkId: string;
  docId: string;
  title: string;
  snippet: string;
  highlights: [number, number][]; // char ranges inside snippet
  page: number | null;
  sectionPath: string | null;
  kind: string;
  score: number;
  collectionId: string | null;
  collectionName: string | null;
};

export type SearchDegraded = "worker_down" | "bm25_only" | "no_reranker" | `model_unavailable:${string}`;

export type SearchResponse = {
  queryId: string;
  query: string;
  lang: "ar" | "en" | "mixed";
  hits: Hit[];
  documents: { docId: string; title: string; hits: Hit[]; bestScore: number }[];
  total: number;
  tookMs: number;
  models: Record<string, { ok: boolean; candidates: number; ms: number }>;
  reranked: boolean;
  degraded: SearchDegraded[];
};

export type Step = {
  tool: "search_library" | "read_document" | "list_documents" | "get_document" | "get_document_links";
  label: string;
  detail?: string;
  at: number;
};

export type Ref = {
  ref: string;
  chunkId: string;
  docId: string;
  title: string;
  snippet: string;
  page: number | null;
  sectionPath: string | null;
};

export type MessageStatus = "running" | "done" | "error" | "cancelled";

export type Message = {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  status: MessageStatus;
  partial: string | null;
  steps: Step[];
  refs: Ref[];
  citations: Ref[];
  model: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: number;
};

export type ConversationSummary = {
  id: string;
  title: string;
  messageCount: number;
  lastMessageAt: number;
  createdAt: number;
};

export type ReportStatus = "queued" | "running" | "ready" | "error" | "cancelled";

export type Report = {
  id: string;
  title: string;
  topic: string;
  status: ReportStatus;
  stage: string | null;
  stageDetail: string | null;
  outline: { heading: string }[];
  sectionsProgress: number;
  contentMd: string | null;
  sources: Ref[];
  related: { docId: string; title: string }[];
  wordCount: number | null;
  model: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export type Graph = {
  nodes: { docId: string; title: string; status: DocStatus; collectionId: string | null; degree: number; summary: string | null }[];
  edges: { linkId: string | null; fromId: string; toId: string; kind: string; score: number; why: string | null }[];
  truncated: boolean;
};

export type Provider = { id: string; label: string; baseUrl: string; apiKey: string; models: { id: string; label: string }[] };

export type Settings = {
  activeEmbedModels: string[];
  rerankerEnabled: boolean;
  rerankerId: string | null;
  linksMinSemantic: number;
  llmProviderId: string;
  llmModel: string;
  llmProviders: Provider[];
  signUpOpen: boolean;
  allowPrivateUrls: boolean;
  defaultCollectionId: string | null;
};

export type Health = {
  ok: boolean;
  worker: { ok: boolean; version: string | null; models: Record<string, boolean>; ms: number | null };
  llm: { ok: boolean; model: string; ms: number | null };
  counts: { documents: number; ready: number; processing: number; failed: number; chunks: number; conversations: number; reports: number };
  queue: { pending: number; running: number };
};

export type Collection = { id: string; name: string; description: string; docCount: number };

export type HistoryKind = "search" | "conversation" | "report" | "document";

export type HistoryResume =
  | { type: "search"; query: string }
  | { type: "conversation"; id: string }
  | { type: "report"; id: string }
  | { type: "document"; id: string };

export type HistoryItem = {
  kind: "search" | "conversation" | "report" | "document";
  at: number;
  title: string;
  subtitle: string | null;
  resume: HistoryResume;
};

export type RecentSearch = { query: string; resultCount: number; createdAt: number };

export type SessionUser = { id: string; name: string; email: string; role: "owner" | "member" };

export type ReaderPage = {
  sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[];
  chunks: { ordinal: number; text: string; page: number | null; sectionPath: string | null; kind: string }[];
  nextOffset: number | null;
  truncated: boolean;
};

export type WatchedFolder = { id: string; path: string; enabled: boolean; recursive: boolean; lastScanAt: number | null; addedCount: number };
