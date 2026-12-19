# Contract v2 — Maktaba as a local data lake (2026-12-20)

Supersedes contract v1 (documents + Ask + Reports). This is the binding agreement between the backend
(`onebase/**`, `scripts/**`, `package.json`, `tests/**`) and the frontend (`web/**`). The frontend only
talks to the backend through `web/src/lib/api.ts`. MCP tools call the same `onebase/lib/*` functions as
the public functions: one implementation, several callers.

Vision: Maktaba is an Arabic-first, **local** data lake. The user declares sources (folders, uploads,
URLs, REST APIs, SQLite, PostgreSQL). Maktaba syncs them on a schedule, infers each dataset's schema,
embeds text incrementally, classifies records, and links data across datasets. AI agents use it over
**MCP** to search, query and build useful information. Maktaba itself has **no chat, no reports, no
per-document summaries**: that is the agent's job.

## 0. Access model (binding)

- **Single local deployment, no accounts, no sign-in.** Remove `auth.config.ts`, the `users` table,
  `account.ts`, `lib/access.ts`, ownership/visibility fields and every `requireUser` call.
- **Access = the machine.** The onebase server binds to `127.0.0.1` only (`--host 127.0.0.1` in the
  `dev`/`serve` scripts and `ONEBASE_HOST=127.0.0.1`). Whoever can run an AI agent on this machine can use it.
- **MCP without auth**: onebase's built-in `defineMcp` requires OAuth/API keys, so it is **removed**. Maktaba
  serves its own MCP endpoint (JSON-RPC 2.0, MCP streamable-HTTP, protocol `2025-06-18`, plain JSON
  responses are fine) from `onebase/http.ts` at **`/mcp`** (fall back to `/lake/mcp` only if onebase
  reserves `/mcp`; record it in `docs/DECISIONS.md`). It rejects requests whose `Origin` header is set and
  is not a localhost origin (DNS-rebinding guard). A stdio bridge `scripts/mcp-stdio.ts` (no dependencies)
  forwards newline-delimited JSON-RPC from stdin to that endpoint, for agents that prefer stdio.
- Connector secrets (DB passwords, API tokens) are **never** stored in the database: a source stores a
  `secretRef`, the name of an env var in `.env.local` that must start with `LAKE_SECRET_`.
  Public functions and MCP never return secret values.

## 1. Data model

All times epoch ms. Ids are strings. Lists return `{ items: T[]; nextCursor: string | null }`.
A missing row throws an Error with Arabic `message` and `code: "not_found"`; bad input `code: "bad_request"`.

### `sources`
`name, kind, config, secretRef: string|null, schedule: { everyMinutes: number } | null, enabled: boolean,
status: "idle"|"syncing"|"error", lastSyncAt: number|null, lastError: string|null, createdAt, updatedAt`

`kind` and its `config`:

| kind | config |
|---|---|
| `folder` | `{ path: string, recursive: boolean, extensions?: string[] }` — one dataset `files` |
| `upload` | `{}` — files and records added from the UI or MCP `add_record`; one dataset `files` (+ `notes` for text records) |
| `url` | `{ urls: string[] }` — pages/files fetched; one dataset `pages` |
| `rest_api` | `{ url, method: "GET"\|"POST", headers?: Record<string,string>, body?: unknown, itemsPath: string /* dot path to the array, "" = root */, idField: string, pagination: { type: "none"\|"page"\|"offset"\|"cursor"\|"link_header", param?: string, sizeParam?: string, size?: number, cursorPath?: string }, maxPages?: number, incrementalField?: string, incrementalParam?: string }` — one dataset per source (key `items`). `secretRef` value goes in the `Authorization` header as given (e.g. `Bearer …`) unless `headers` has `"{{secret}}"`, which is replaced. |
| `sqlite` | `{ path: string, tables: TableSpec[] }` — opened **read-only** |
| `postgres` | `{ tables: TableSpec[] }` — connection URL comes from `secretRef`; every query runs in a `READ ONLY` transaction with a statement timeout |

`TableSpec = { name: string, query?: string /* SELECT only */, idColumn: string, updatedColumn?: string }`
— one dataset per table (key = `name`). With `updatedColumn`, sync is incremental (`> last cursor`); without it,
the full table is re-read and rows are compared by `contentHash`.

### `syncRuns`
`sourceId, trigger: "schedule"|"manual"|"mcp", status: "running"|"ok"|"error"|"cancelled", startedAt,
finishedAt: number|null, counts: { seen, added, updated, unchanged, removed, failed }, error: string|null,
log: string[] /* last 200 lines, Arabic or plain */`. Index (sourceId, startedAt).

### `datasets`
`sourceId, key, name, description: string|null, kind: "documents"|"table", schema: Field[],
mapping: { idField: string|null, titleField: string|null, textFields: string[], dateField: string|null },
embed: boolean, recordCount, embeddedCount, pendingCount, errorCount, cursor: string|null,
lastSyncAt: number|null, createdAt, updatedAt`. Index (sourceId, key).

`Field = { name, type: "string"|"text"|"number"|"boolean"|"date"|"json", nullable: boolean,
distinctCount: number|null, samples: string[] /* ≤5 */, role: "id"|"title"|"text"|"date"|"category"|null }`

Schema is inferred from rows on each sync (text = long or multi-word strings, category = low
distinct ratio). The user may edit `mapping`, `embed`, `name`, `description` and field `role`s; edits
survive re-inference. `documents` datasets have the fixed schema
`title, filename, mimeType, pageCount, language, url, path`.

### `records`
`datasetId, sourceId, externalId, contentHash, title, fields: Record<string, unknown>, text: string /* projected text for search, ≤ 200 kB */,
date: number|null, status: "pending"|"processing"|"ready"|"error"|"skipped", stage: string|null, error: string|null,
chunkCount, storageId: string|null, mimeType: string|null, filename: string|null, pageCount: number|null,
language: "ar"|"en"|"mixed"|null, removedAt: number|null, createdAt, updatedAt, indexedAt: number|null`.
Indexes: (datasetId, externalId) unique in practice, (datasetId, updatedAt), (status), (contentHash).
`bodies` — `recordId, markdown` for parsed files.

### `chunks`
As v1 but `recordId, datasetId` replace `docId`; `filterFields: ["datasetId", "recordId"]` on the search
index and every vector index. Vector fields stay one per embedding model.

### Classification
`labels` — `name, normName, parentId: string|null, description: string|null, origin: "user"|"auto", createdAt`.
`recordLabels` — `recordId, datasetId, labelId, score, origin: "auto"|"user", status: "suggested"|"accepted"|"rejected", createdAt`.
Auto-classification is embedding-based: each label's `name + description` is embedded; a record whose
embedding is within threshold of a label gets a `suggested` row. The local LLM is used only for
`labels:suggestTaxonomy` (propose labels from a dataset's samples) and is optional.

### Relationships
`entities` (`name, normName, type`), `recordEntities` (`recordId, datasetId, entityId, weight`) — entities
come from `category`-role field values and detected named values (no LLM required).
`links` — `fromId, toId` (record ids), `kind: "semantic"|"entity"|"field"|"manual"`, `score, why, createdAt`.
`datasetLinks` — rollup for the map: `fromDatasetId, toDatasetId, kind: "field"|"entity"|"semantic",
fromField: string|null, toField: string|null, score, count, updatedAt`. `field` links are found by value
overlap between columns (e.g. `orders.customer_id` ↔ `customers.id`).

`settings` and `systemState` stay. **Removed tables**: users, collections, searches, conversations,
messages, reports, watchedFolders, documents, docEntities.

## 2. Pipeline

Sync (per source, an action on the `sync` queue): read rows/files → upsert records by
`(datasetId, externalId)` with `contentHash` → unchanged rows untouched, changed rows go `pending`,
vanished rows get `removedAt` (full-read sources only) → update counts, schema and cursor → write the
`syncRuns` row → enqueue processing. A cron (`sync scheduler`, every minute) starts sources whose
`schedule` is due; a source never runs twice at once.

Process (per record, `process` queue): parse files with the worker → build `text` from
`mapping.textFields` (or body) → chunk → embed with each enabled model (only if `dataset.embed`) →
classify → entities → semantic links (top 5 neighbours in **other** records, threshold in settings).
Idempotent; skips when `contentHash` equals the last indexed hash. After a sync finishes, recompute
`datasetLinks` for that source's datasets. Rebuild jobs (model or taxonomy change) re-queue records.

## 3. Public functions (no auth)

Namespace:function — args → result. `Paged<T> = { items: T[], nextCursor: string|null }`.

**Overview**
- `lake:overview` () → `{ totals: { sources, datasets, records, chunks, embedded, pending, errors, labels },
  sources: SourceSummary[], datasets: DatasetSummary[], datasetLinks: DatasetLink[],
  labels: { id, name, count }[] /* top 20 by accepted+suggested */, recentRuns: SyncRun[] /* 10 */ }`

**Sources**
- `sources:list` () → `SourceSummary[]` = source row (no secret) + `{ id, datasetCount, recordCount, lastRun: SyncRun|null, nextRunAt: number|null }`
- `sources:get` { id } → `SourceSummary & { datasets: DatasetSummary[] }`
- `sources:create` { name, kind, config, secretRef?, schedule? } → `{ id }` (validates config; starts a first sync)
- `sources:update` { id, name?, config?, secretRef?, schedule?, enabled? } → `null`
- `sources:remove` { id } → `null` (deletes its datasets, records, chunks, labels links, runs, and stored files)
- `sources:test` (action) { kind, config, secretRef? } → `{ ok: boolean, error: string|null, datasets: { key, name, fields: Field[], sample: Record<string,unknown>[] /* ≤5 */, estimatedCount: number|null }[] }`
- `sources:sync` { id } → `{ runId }`;  `sources:cancel` { id } → `null`
- `sources:runs` { id, limit? } → `SyncRun[]`;  `sources:run` { runId } → `SyncRun`
- `sources:secrets` () → `{ names: string[] }` — `LAKE_SECRET_*` names present in the env, never values

**Datasets & records**
- `datasets:list` { sourceId? } → `DatasetSummary[]` = dataset row + `{ id, sourceName, sourceKind, topLabels: {id,name,count}[] }`
- `datasets:get` { id } → `DatasetSummary & { links: DatasetLink[] }`
- `datasets:update` { id, name?, description?, mapping?, embed?, fieldRoles?: Record<string, Field["role"]> } → `null` (re-queues records when mapping/embed changes)
- `datasets:records` { id, where?: Where, sort?: { field, dir: "asc"|"desc" }, limit? (≤200, default 50), cursor? } → `Paged<RecordSummary>`
  `Where = Record<string, unknown | { op: "eq"|"ne"|"gt"|"gte"|"lt"|"lte"|"contains"|"in", value: unknown }>` on `fields` (plus `status`, `labelId`)
- `records:get` { id } → `RecordDetail` = record + `{ datasetName, sourceName, labels: { id, labelId, name, score, origin, status }[], entities: { id, name, type }[], linkCount, fileUrl: string|null }`
- `records:read` { id, offset?, limit? } → `{ recordId, title, chunks: { ordinal, text, page, sectionPath }[], total }`
- `records:related` { id, limit? } → `{ items: { record: RecordSummary, kind, score, why }[] }` (links + field-value matches)
- `RecordSummary = { id, datasetId, title, date, status, snippet /* ≤240 chars */, fields /* first 8 */, labels: string[] }`

**Files**
- `files:generateUploadUrl` () → `string`;  `files:add` { sourceId, storageId, filename, mimeType } → `{ recordId }` (upload sources only)
- `files:addText` { sourceId, title, text, fields? } → `{ recordId }` (upload sources, dataset `notes`)

**Search**
- `search:run` (action) { q, datasetIds?, labelIds?, from?, to?, limit? (default 20) } →
  `{ hits: { recordId, datasetId, datasetName, title, snippet, highlights: [start,end][], score, chunkOrdinal, page }[], latencyMs, models: string[], degraded: string[] }`
  Hybrid as v1 (dense per model + lexical on `norm` + optional rerank), Arabic normalization kept.

**Labels**
- `labels:list` () → `{ id, name, parentId, description, origin, acceptedCount, suggestedCount }[]`
- `labels:create` { name, parentId?, description? } → `{ id }`;  `labels:update` { id, name?, parentId?, description? };  `labels:remove` { id }
- `labels:review` { recordLabelId, accept: boolean } → `null`;  `labels:assign` { recordId, labelId } → `null`
- `labels:suggestTaxonomy` (action) { datasetId } → `{ suggestions: { name, description }[] }` (needs the LLM; throws `code: "unavailable"` without one)
- `labels:reclassify` { datasetId? } → `null`

**System**
- `system:status` () → `{ worker: { ok, models: string[], error }, llm: { ok, model, error }, queues: { sync: {pending,running}, process: {pending,running} }, mcp: { url, stdio: string /* command line */ }, version }`
- `settings:get` () → `{ embeddingModels: string[], rerank: boolean, semanticLinkThreshold, labelThreshold, llmModel: string|null }`;  `settings:set` (partial) → `null`

## 4. MCP tools (at `/mcp`)

Server `instructions` tell the agent: Maktaba is a local data lake; call `describe_lake` first; use
`search` for meaning and `query_records` for exact field filters; read with `read_record`; follow
`get_related`; cite records as `[record:<id>]` with dataset name; never invent data. A prompt
`how_to_use_maktaba` returns the same guidance. Every tool has `annotations`
(`readOnlyHint` etc.) and returns JSON text content (`structuredContent` too).

| tool | args | does |
|---|---|---|
| `describe_lake` | — | sources, datasets with schema summary, dataset links, top labels, totals, freshness |
| `list_datasets` | `sourceId?` | dataset summaries |
| `get_dataset_schema` | `datasetId` | fields, types, roles, samples, mapping, counts |
| `search` | `query, datasetIds?, labelIds?, from?, to?, limit?` | `search:run` |
| `query_records` | `datasetId, where?, sort?, limit?, cursor?` | `datasets:records` |
| `get_record` | `recordId` | `records:get` |
| `read_record` | `recordId, offset?, limit?` | `records:read` |
| `get_related` | `recordId, limit?` | `records:related` |
| `list_labels` | — | taxonomy with counts |
| `add_record` | `sourceId?, title, text, fields?` | `files:addText`; without `sourceId` uses (creates) an upload source named «ملاحظات الوكلاء» |
| `label_record` | `recordId, labelId` | `labels:assign` |
| `sync_source` | `sourceId` | `sources:sync` with trigger `mcp` |

## 5. UI routes (RTL Arabic, no sign-in)

- `/` **خريطة البيانات**: totals tiles; a map (sources → datasets, dataset ↔ dataset links with kind);
  label distribution; sync health (last run per source, errors, freshness). Empty state → add a source.
- `/sources` list · `/sources/new` wizard (kind → config → test & preview sample → schedule → save) ·
  `/sources/:id` (config edit, sync now/cancel, runs with log, datasets).
- `/datasets/:id` schema table (types, roles editable), mapping editor, embed toggle, records table with
  filters and sort, labels, linked datasets.
- `/records/:id` fields, text reader, labels (accept/reject/assign), related records.
- `/explore?q=` hybrid search with filters (datasets, labels, date range).
- `/labels` taxonomy editor, suggestions to review, "suggest taxonomy" per dataset.
- `/agents` MCP: URL, ready-to-copy commands (`claude mcp add --transport http maktaba <url>` and the stdio
  command), tools list, live status.
- `/settings` embedding models, rerank, thresholds, LLM model.
- **Removed**: welcome/sign-in, connect, ask, reports, history, library, doc, graph pages.
