# Contract — data model, backend API, MCP tools

This is the agreement between the three builders (worker, backend, frontend). The backend must implement
every function below with these names, arguments and result shapes. The frontend only ever talks to them
through `web/src/lib/api.ts`. The MCP tools and the agent's internal tools call the same handlers.

Marked **VERIFY** = an assumption about onebase that the backend builder confirms against
`~/code/onebase/docs/` and source before relying on it.

Conventions:

- ids are strings. Times are epoch milliseconds (numbers). Text the user sees is Arabic.
- Lists return `{ items: T[]; nextCursor: string | null }`. A missing entity makes the function throw an
  Error with an Arabic `message` and `code: "not_found"`.
- `ownerId` is always the signed-in user; the client never sends it. Cross-user access throws
  `code: "forbidden"`.
- Shared logic lives in `onebase/lib/*` as plain functions that take explicit arguments (already resolved
  user id). Each capability gets three thin wrappers: a public onebase function, an MCP tool, and an
  internal entry used by the agent loop. One implementation, three callers.

---

## 1. Data model (logical tables)

`documents` — one row per file / URL / note.
`id, ownerId, ownerName, title, sourceKind: "file"|"folder"|"url"|"text"|"mcp", filename, mimeType, kind,
language, arRatio, pageCount, wordCount, chunkCount, linkCount, status, error, duplicateOf, url, sha256,
storageId, collectionId, collectionName, visibility: "shared"|"private", tags: string[], summary, keyPoints:
string[], keywords: string[], questions: string[], authors: string[], folderPath, folderMtime, folderSize,
folderState: "present"|"changed"|"removed"|null, enrichStatus, linkStatus, cardStorageId, warnings: string[],
createdAt, updatedAt, indexedAt, lastOpenedAt, openedCount, deletedAt`
Indexes: by collection, by status, by owner, by createdAt, unique sha256 (where not null), unique url
(where not null), unique folderPath (where not null).

`bodies` — `docId` (unique), `markdown`, `meta` (worker parse meta json).

`sections` — `docId, ordinal, level, title, pageFrom, pageTo`. Index (docId, ordinal).

`chunks` — `docId, ordinal, text, norm, page, sectionPath, sectionOrdinal, kind, tokens`.
Index (docId, ordinal). Full-text search index on `norm`. **One vector index per embedding model** over the
same rows (field names `vEmbeddinggemma`, `vBgeM3`, `vQwen3Emb`, `vE5Small`; dimensions from
WORKER_API §3.1). **VERIFY** how onebase handles several vector indexes on one table and how to leave a
vector empty for a model; if that is not supported use one table per model (`chunks_<model>`: docId,
chunkOrdinal, vector) — record it in DECISIONS.md.

`entities` — `name, normName (unique), type, description`.
`docEntities` — `docId, entityId, weight`. Index by entity, index by doc.

`links` — `fromId, toId, kind: "semantic"|"cite"|"entity"|"manual", score, why, note, createdById, createdAt`.
Unique (fromId, toId, kind). Index by fromId, index by toId.

`collections` — `name, description, ownerId, createdAt`. Soft delete via documents' `collectionId = null`.

`searches` — `ownerId, query, resultCount, latencyMs, createdAt`. Index (ownerId, createdAt).

`conversations` — `ownerId, title, messageCount, lastMessageAt, createdAt`. Index (ownerId, lastMessageAt).

`messages` — `conversationId, role: "user"|"assistant", content, status: "running"|"done"|"error"|"cancelled",
partial, steps, refs, citations, model, toolCalls, latencyMs, error, createdAt`. Index (conversationId, createdAt).

`reports` — `ownerId, title, topic, scope, status: "queued"|"running"|"ready"|"error"|"cancelled", stage,
stageDetail, outline, sectionsProgress, contentMd, sources, related, wordCount, model, error, createdAt, updatedAt`.
Index (ownerId, createdAt).

`settings` — `key (unique), value, updatedAt`.
`watchedFolders` — `path (unique), enabled, recursive, lastScanAt, addedCount, updatedAt`.
`systemState` — `key (unique), value, updatedAt` (cached worker / LLM health, counts).

---

## 2. Shapes

```ts
type DocStatus = "queued" | "parsing" | "chunking" | "embedding" | "ready" | "error";
type EnrichStatus = "pending" | "running" | "done" | "skipped" | "error";
type LinkStatus = "pending" | "running" | "done" | "error";

type DocSummary = {
  id: string; title: string; status: DocStatus; sourceKind: string; kind: string; language: string | null;
  pageCount: number | null; wordCount: number | null; chunkCount: number; linkCount: number;
  collectionId: string | null; collectionName: string | null; summary: string | null;
  filename: string | null; url: string | null; ownerName: string; error: string | null;
  duplicateOf: string | null; enrichStatus: EnrichStatus; linkStatus: LinkStatus;
  folderState: "present" | "changed" | "removed" | null;
  createdAt: number; updatedAt: number; indexedAt: number | null;
};

type DocDetail = DocSummary & {
  keyPoints: string[]; keywords: string[]; questions: string[]; authors: string[]; tags: string[];
  visibility: "shared" | "private"; folderPath: string | null; warnings: string[];
  sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[];
  figures: { index: number; page: number | null; caption: string | null; url: string }[];
  tables: { index: number; page: number | null; caption: string | null }[];
  cardUrl: string | null;                 // wide thumbnail of page 1, for cards
  downloadUrl: string | null;             // original file
  bodyUrl: string | null;                 // always null: the body comes from documents.body (see §4)
  links: { docId: string; title: string; kind: string; score: number; why: string | null }[]; // top 8
};

type Hit = {
  ref: string;                            // "R1"
  chunkId: string; docId: string; title: string; snippet: string;
  highlights: [number, number][];         // char ranges inside snippet, for the query terms
  page: number | null; sectionPath: string | null; kind: string;
  score: number;                          // 0..1, comparable within one response
  collectionId: string | null; collectionName: string | null;
};

type SearchResponse = {
  queryId: string; query: string; lang: "ar" | "en" | "mixed";
  hits: Hit[];                            // ranked
  documents: { docId: string; title: string; hits: Hit[]; bestScore: number }[];
  total: number; tookMs: number;
  models: Record<string, { ok: boolean; candidates: number; ms: number }>;
  reranked: boolean;
  degraded: string[];                     // "worker_down" | "bm25_only" | "no_reranker" | "model_unavailable:<id>"
};

type Step = { tool: "search_library" | "read_document" | "list_documents" | "get_document" | "get_document_links";
  label: string; detail?: string; at: number };
type Ref = { ref: string; chunkId: string; docId: string; title: string; snippet: string; page: number | null;
  sectionPath: string | null };
type Message = { id: string; conversationId: string; role: "user" | "assistant"; content: string;
  status: "running" | "done" | "error" | "cancelled"; partial: string | null; steps: Step[]; refs: Ref[];
  citations: Ref[]; model: string | null; latencyMs: number | null; error: string | null; createdAt: number };
type ConversationSummary = { id: string; title: string; messageCount: number; lastMessageAt: number; createdAt: number };

type Report = { id: string; title: string; topic: string; status: "queued" | "running" | "ready" | "error" | "cancelled";
  stage: string | null; stageDetail: string | null; outline: { heading: string }[]; sectionsProgress: number;
  contentMd: string | null; sources: Ref[]; related: { docId: string; title: string }[]; wordCount: number | null;
  model: string | null; error: string | null; createdAt: number; updatedAt: number };

type Graph = { nodes: { docId: string; title: string; status: DocStatus; collectionId: string | null;
  degree: number; summary: string | null }[];
  edges: { linkId: string | null; fromId: string; toId: string; kind: string; score: number; why: string | null }[];
  truncated: boolean };

type Settings = { activeEmbedModels: string[]; rerankerEnabled: boolean; rerankerId: string | null;
  linksMinSemantic: number; llmProviderId: string; llmModel: string; llmProviders: Provider[]; signUpOpen: boolean;
  allowPrivateUrls: boolean; defaultCollectionId: string | null };
type Provider = { id: string; label: string; baseUrl: string; apiKey: string; models: { id: string; label: string }[] };

type Health = { ok: boolean; worker: { ok: boolean; version: string | null; models: Record<string, boolean>; ms: number | null };
  llm: { ok: boolean; model: string; ms: number | null }; counts: { documents: number; ready: number; processing: number;
  failed: number; chunks: number; conversations: number; reports: number }; queue: { pending: number; running: number } };
```

---

## 3. Backend functions

### account (work signed out, except `me` returns null then)
- `account.status()` query → `{ ownerExists, signUpOpen }`.
- `account.me()` query → `{ id, name, email, role } | null` (the web's session check).
- `account.signUp({ name, email, password })` action → `{ ok: true }`: the first account becomes the owner, later
  ones members, only while `signUpOpen`. Errors: `bad_request` (email, password < 8), `conflict` (email taken),
  `forbidden` (closed). The client then signs in with onebase's `POST /api/auth/signin`.

### documents
- `documents.list({ collectionId?, status?, q?, tag?, limit? = 50, cursor? })` query → `{ items: DocSummary[], nextCursor }`
  (newest first; `q` matches title / filename / keywords; excludes soft-deleted).
- `documents.get({ id })` query → `DocDetail`.
- `documents.read({ id, sectionOrdinal?, offset? = 0, limit? = 40 })` query →
  `{ sections, chunks: { ordinal, text, page, sectionPath, kind }[], nextOffset: number | null, truncated: boolean }`
  (chunk texts for the reader, starting at `offset` or at the first chunk of `sectionOrdinal`).
- `documents.uploadUrl({ filename, mimeType, sizeBytes })` mutation → `{ uploadUrl, storageId, expiresAt }`
  (client then PUT/POSTs the bytes to `uploadUrl` exactly as onebase's file-storage doc describes — VERIFY).
- `documents.addUploaded({ storageId, filename, title?, collectionId? })` mutation → `{ id }`.
- `documents.addText({ title, text, collectionId? })` mutation → `{ id }`.
- `documents.addUrl({ url, collectionId? })` action → `{ id }`.
- `documents.update({ id, title?, collectionId?, tags?, visibility? })` mutation.
- `documents.remove({ id })` mutation (soft delete). `documents.restore({ id })` mutation.
- `documents.retry({ id })` mutation (re-run a failed pipeline). `documents.reindex({ id })` mutation (re-run from parse).
- `documents.markOpened({ id })` mutation.
- `documents.body({ id })` query → `{ title, markdown }` (the whole document as Markdown).

### search
- `search.run({ query, collectionId?, docId?, models?, rerank?, limit? = 20, saveHistory? = true })` action → `SearchResponse`.
- `search.suggest({ q })` query → `{ suggestions: string[] }` (≤ 8: past queries + document titles + keywords).
- `searches.recent({ limit? = 30 })` query → `{ items: { query, resultCount, createdAt }[] }`. `searches.clear()` mutation.

### conversations + agent
- `conversations.list({ limit? = 50, cursor? })` query → `{ items: ConversationSummary[], nextCursor }`.
- `conversations.get({ id })` query → `{ conversation: ConversationSummary, messages: Message[] }`.
- `conversations.create({ title? })` mutation → `{ id }`. `conversations.rename({ id, title })`, `conversations.remove({ id })` mutations.
- `agent.ask({ conversationId, question, model? })` action → `{ messageId }` (returns at once; see AGENT_LAYER §2).
- `messages.get({ id })` query → `Message`. `messages.cancel({ id })` mutation.
- `messages.feedback({ id, value: 1 | -1 })` mutation.

### reports
- `reports.list({ limit? = 30 })` query → `{ items: Report[], nextCursor }`. `reports.get({ id })` query → `Report`.
- `reports.create({ topic, collectionId?, docIds?, title?, model? })` action → `{ id }`.
- `reports.cancel({ id })`, `reports.remove({ id })` mutations.
- `reports.exportFile({ id, format: "md" | "html" })` query → `{ filename, mime, content }` (ready reports only; the web saves it as a download).

### graph + links
- `graph.get({ centerId?, collectionId?, depth? = 1, kinds?: string[], limit? = 150 })` query → `Graph`.
- `links.create({ docIdA, docIdB, note? })` mutation → `{ id }`. `links.remove({ id })` mutation.

### collections
- `collections.list()` query → `{ items: { id, name, description, docCount }[] }`.
- `collections.create({ name, description? })` mutation → `{ id }`. `collections.update({ id, name?, description? })`,
  `collections.remove({ id })` mutations (remove detaches its documents, does not delete them).

### history
- `history.recent({ limit? = 40 })` query → `{ items: HistoryItem[] }` where
  `HistoryItem = { kind: "search" | "conversation" | "report" | "document"; at: number; title: string; subtitle: string | null;
  resume: { type: "search"; query: string } | { type: "conversation"; id: string } | { type: "report"; id: string } | { type: "document"; id: string } }`.
- `history.clear({ kinds?: string[] })` mutation.

### settings + folders + system
- `settings.get()` query → `Settings` (non-owner users get everything except `llmProviders[].apiKey`, which is `""`).
- `settings.update(patch: Partial<Settings>)` mutation (owner only; `llmProviders` only editable by owner).
- `settings.discoverModels({ providerId, baseUrl, apiKey? })` action (owner only) → `{ ok, ms, error, models: [{id,label}] }`:
  the provider's chat models from `GET {baseUrl}/models` (`onebase/lib/llm.ts` `listModels`; embedding and reranker ids left out).
  `apiKey` `""` or `"***"` means the stored key of `providerId`. Nothing is saved: the UI fills the provider's models and the owner saves.
- `watchedFolders.list()` query → `{ items: { id, path, enabled, recursive, lastScanAt, addedCount }[] }`.
- `watchedFolders.upsert({ path, enabled?, recursive? })` mutation → `{ id }`. `watchedFolders.remove({ id })` mutation.
- `watchedFolders.scan()` action → `{ added: number; updated: number; removed: number }`.
- `system.health()` action → `Health` (live; also cached into `systemState` by a cron every 60 s).
- `system.status()` query → `{ health: Health | null, watchedFolders: number, watchedFolderPaths: string[] }` (from cache).

---

## 4. HTTP endpoints

None of Maktaba's own. onebase answers every `/api/*` path itself (404 for unknown ones) before user HTTP
routes are consulted, so the planned `/api/account/*`, `/api/documents/:id/body.md` and
`/api/reports/:id/export.*` became the functions `account.*`, `documents.body` and `reports.exportFile`.
Original files, card and figure images use onebase storage URLs (`ctx.storage.getUrl`) returned in `DocDetail`.
Health for the UI is `system.status` / `system.health`.

---

## 5. MCP tools (`onebase/mcp.ts`)

onebase serves them at `/mcp` (streamable HTTP, JSON answers) with OAuth 2.1 or API keys
(`~/code/onebase/docs/mcp.md`). Input fields are camelCase. A tool runs as the approving user: it calls the same
functions as the web app, so it sees only what that user sees. Consent page: `/connect?request=…` (web route,
never framed, shows the redirect host, lets the user drop scopes). Connected agents and API keys:
Settings → الوكلاء (MCP), over onebase's `/api/mcp/connections`, `/api/mcp/connections/revoke`, `/api/mcp/keys`.
Scopes: `read`, `write`, `agent` (uses the language model).

| Tool | Input | Output | Scope |
|---|---|---|---|
| `search_library` | `{ query, collectionId?, docId?, limit? = 10, rerank? }` | `{ query, hits: { ref, docId, title, snippet, page, sectionPath, score }[], documents: { docId, title, hitCount }[], tookMs, degraded }` | read |
| `list_documents` | `{ collectionId?, status?, q?, limit? }` | `{ items: DocSummary[], nextCursor }` | read |
| `get_document` | `{ docId }` | `{ document: DocDetail }` | read |
| `read_document` | `{ docId, sectionOrdinal?, offset? = 0, maxChars? = 6000 }` | `{ docId, title, sectionOrdinal, content, chunks: Ref-like [], next: { offset } \| null }` | read |
| `get_document_links` | `{ docId, limit? = 20 }` | `{ items: { linkId, docId, title, kind, score, why }[] }` | read |
| `get_graph` | `{ centerId?, collectionId?, depth?, kinds? }` | `Graph` | read |
| `list_collections` | `{}` | `{ items }` | read |
| `library_status` | `{}` | `Health` | read |
| `add_document` | `{ title?, text?, url?, collectionId? }` (exactly one of text/url) | `{ document: DocSummary }` | write |
| `link_documents` | `{ docIdA, docIdB, note? }` | `{ link }` | write |
| `ask_library` | `{ question, collectionId?, docIds?, history?: { role, content }[], model? }` | `{ answer, citations: Ref[], steps: Step[] }` — synchronous | agent |
| `generate_report` | `{ topic, collectionId?, docIds?, title?, wait? = false }` | `{ reportId, report: Report }` (with `wait:true` returns when ready) | agent |
| `get_report` | `{ reportId }` | `{ report: Report }` | read |

Tool descriptions are written for an agent audience, in English, and say what the tool is good for
("Hybrid semantic + keyword search over a local Arabic/English document library…").

---

## 6. What the backend needs from the worker, in order

1. `GET /v1/config` at start-up (models, dimensions, loaded flags) → stored in `systemState`, shown in settings.
2. `POST /v1/parse` → markdown, sections, chunks, tables, figures.
3. `POST /v1/embed` per model → vectors for chunks and for queries.
4. `POST /v1/rerank` → final ordering.

If the worker is down: ingest pauses (`status:"queued"`, retried by a cron every minute), search falls back
to lexical, Ask and reports answer from lexical results with a note in `degraded`.
