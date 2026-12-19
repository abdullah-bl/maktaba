# مكتبة (Maktaba) — Architecture (v1)

Arabic-first, local-first, agentic digital library on **onebase**.
Companion documents (read the ones for your area, fully, before writing code):

- `docs/CONTRACT.md` — data model, backend function API, result shapes, MCP tools.
- `docs/WORKER_API.md` — Python model worker HTTP API, model lineup, Arabic text rules.
- `docs/AGENT_LAYER.md` — Ask agent loop, reports, graph logic.
- `docs/UI_SPEC.md` — frontend information architecture + design brief.

If you must deviate from any of them: append one dated line to `docs/DECISIONS.md`.
Do not rewrite these documents. Anything marked **VERIFY** is an assumption about a third-party API
(onebase, docling, sentence-transformers…) that you must confirm against real docs/source first.

---

## 0. What we are building (v2, 2026-12-20)

> v2 supersedes v1. `docs/CONTRACT.md` (v2) and `docs/DATA_LAKE_PLAN.md` are authoritative; sections below
> that describe documents, Ask, reports, accounts or watched folders are v1 history.

A **local, Arabic-first data lake for AI agents**. The user declares sources (folders, uploads, URLs, REST
APIs, SQLite, PostgreSQL). Maktaba syncs them on a schedule, infers each dataset's schema, embeds text
incrementally (EmbeddingGemma + BGE-M3, Qwen3 reranker), classifies records against a taxonomy, and links
datasets (field-value overlap, shared entities, semantic similarity). The web app shows the shape of the data:
sources, datasets, links, labels, sync health. Agents use it over **MCP** (`/mcp`, plus a stdio bridge) to
describe, search, query, read and follow links. No chat, reports or summaries inside Maktaba: agents do that.

Principles:

- **Local only, no accounts.** The server binds to 127.0.0.1; access is the machine. Secrets stay in `.env.local`.
- **Arabic quality first** in normalization, search and copy. RTL UI.
- **Incremental.** Content hashes decide what to re-embed; every sync is logged.
- **Grounded.** Agents cite `[record:<id>]`; the lake never invents data.
- **MCP-first.** MCP tools call the same `onebase/lib/*` code as the UI.

Backend modules (v2): `sources.ts`, `sync.ts`, `process.ts`, `datasets.ts`, `records.ts`, `files.ts`,
`labels.ts`, `lake.ts`, `search.ts`, `links.ts`, `settings.ts`, `system.ts`, `http.ts` (MCP),
`lib/connectors/*`, `lib/infer.ts`, `lib/linking.ts`, `lib/where.ts`, `lib/mcp.ts`.

---

## 1. Repo layout, ports, ownership

```
~/code/maktaba/
├─ ARCHITECTURE.md          this overview
├─ docs/                    CONTRACT.md, WORKER_API.md, AGENT_LAYER.md, UI_SPEC.md, DECISIONS.md, MODELS.md
├─ package.json             backend project (onebase + bun)
├─ onebase/                 backend modules
│   ├─ schema.ts            tables + indexes
│   ├─ documents.ts         library CRUD + ingest pipeline
│   ├─ search.ts            hybrid search, fusion, rerank
│   ├─ graph.ts             links + graph queries
│   ├─ conversations.ts     Ask agent history
│   ├─ reports.ts           report jobs
│   ├─ history.ts           unified history
│   ├─ settings.ts          settings + watched folders
│   ├─ system.ts            health / status
│   ├─ mcp.ts               MCP server
│   ├─ http.ts              exports, health, file download
│   ├─ crons.ts             folder scan cron
│   ├─ auth.config.ts       password auth
│   ├─ components.ts        work queues
│   └─ lib/                 arabic.ts, llm.ts, workerClient.ts, ingest.ts, refs.ts, prompts.ts, types.ts
├─ web/                     React SPA (Vite + TS), builds into ../public/
├─ worker/                  Python model service (FastAPI)
├─ scripts/                 start / stop / status / seed
└─ .mock/                   THROWAWAY onebase project used only in the frontend foundation wave
```

Module names above are recommendations; the **function names and shapes in `docs/CONTRACT.md` are binding**.

Ports / URLs:

| Service | URL |
|---|---|
| App (onebase) | `http://127.0.0.1:8791` |
| Model worker | `http://127.0.0.1:8796` |
| Mock backend (frontend foundation wave only) | `http://127.0.0.1:8797` |
| LM Studio (OpenAI-compatible) | `http://127.0.0.1:1235/v1` |

Ownership (builders work in parallel): backend owns `package.json`, `onebase/**`, `scripts/**`; frontend owns
`web/**` (and `.mock/**` during the foundation wave); the worker builder owns `worker/**` and `docs/MODELS.md`.
Nobody edits another area, nobody edits `~/code/onebase` or any other `~/code` project, nobody commits to git.

Nobody leaves a background process running except under `systemd-run --user` units (see §15).

---

## 1a. Environment facts (already verified — do not re-check)

- NVIDIA GB10 (aarch64), RAM 121 GB, about 2 TB free disk.
- `~/.sandbox/venvs/gpu-ml` has torch 2.11.0+cu130 with CUDA working on this machine — use it as the
  reference for how to install torch in a new venv.
- `uv` 0.13.5. System python 3.12.3 (PEP 668 locked); uv-managed 3.13 and 3.14 available.
- `docling` is not installed anywhere. Latest v2 line on PyPI: 2.159.0 (docling-core 2.110.0).
- bun 1.4.5. onebase CLI 0.3.1; source and docs at `~/code/onebase` (clean checkout at commit 70a288a).
- HuggingFace cache already contains `BAAI/bge-m3`, `Qwen/Qwen3-Reranker-0.6B` (plus a GGUF),
  `intfloat/multilingual-e5-small`, `Qwen/Qwen3-Embedding-4B`, `unsloth/embeddinggemma-2-GGUF`.
- LM Studio serves `qwen/qwen4-35b-a3b` and `lfm3-omni-2b` at `http://127.0.0.1:1235/v1`.
- Ports 8791, 8796, 8797, 5173 are free.
- Arabic fonts installed: IBM Plex Sans Arabic, Amiri, Kacst*. Playwright chromium and google-chrome exist
  for screenshots.
- onebase skill: `skill_view(name='onebase')`, or read
  `~/.hermes/skills/software-development/onebase/SKILL.md` and its `references/`.
- Design skills on disk: `~/.agents/skills/design-taste-frontend/` and
  `~/.agents/skills/frontend-design/`.
- Hermes background terminals have a memory cgroup limit that kills heavy model loads. Run heavy things in
  the foreground (timeout up to 600 s) or under `systemd-run --user -p MemoryMax=64G`.
- Tool output gets truncated easily in this environment. Redirect big outputs to files under
  `~/code/maktaba/.logs/` and print only the few lines you need.

---

## 2. Stack

- Backend: onebase 0.3.1 — SQLite, reactive queries, built-in vector search and full-text search, work queue,
  file storage, password auth, MCP endpoint.
- Frontend: React 19 + Vite + TypeScript, no external UI kit. Builds into `public/` (git-ignored) and is
  served by onebase at `/`. Fonts self-hosted through `@fontsource/*` packages.
- Worker: Python venv at `~/.sandbox/venvs/maktaba-worker` — docling 2.x, sentence-transformers, FastAPI,
  uvicorn, pypdfium2, Pillow.
- LLM: any OpenAI-compatible endpoint, LM Studio first. Providers configured in env (§15).

---

## 4. Ingestion pipeline

Stages (document.status): `queued → parsing → chunking → embedding → ready`, or `error`.
Enrichment (LLM summary etc.) and link computation run **after** `ready` in the background
(`enrichStatus`, `linkStatus`) so search works as soon as embeddings are in.

1. **Add** — one of: upload (onebase file storage), watched folder scan, URL fetch, pasted text, MCP call.
   Creates a `documents` row (`status:"queued"`), deduplicated by sha256 for files / by normalized URL for links.
   A duplicate gets `duplicateOf` set and is still listed, flagged in the UI.
2. **Parse** (work-queue action `ingest.process`) — send the bytes to the worker `POST /v1/parse`.
   Files over 25 MB use the async job form (`202 {jobId}` then poll `GET /v1/jobs/{id}`).
   The worker returns markdown, sections, chunks, tables, figures, language stats, warnings.
3. **Store** — `bodies`, `sections`, `chunks` rows; title (user title, else worker-detected, else filename).
4. **Embed** — all chunk texts → worker `POST /v1/embed` (task `"document"`, batches of 64) for **every active
   model**, writing one vector row per (chunk, model). Done when at least one model finished; models that
   failed are retried later. Then `status:"ready"`, `indexedAt`.
5. **Enrich** (`ingest.enrich`) — one structured LLM call per document producing Arabic `summary`, `keyPoints`,
   `keywords`, `questions`, `entities`, `authors`. Upsert `entities` / `docEntities`. `enrichStatus` reflects it.
6. **Link** (`ingest.link`) — compute links to existing documents (rules in `docs/AGENT_LAYER.md` §3),
   upsert `links`, update `linkCount`. New links trigger nothing further (one-directional computation is fine).
7. **Folder scan** (`ingest.scanFolders`, cron every minute + manual) — for each enabled watched folder:
   new files are added; files whose mtime+size changed are re-processed; files that vanished are marked
   `folderState:"removed"` (kept in the library, original copy retained in storage).

Failures set `status:"error"` with an Arabic `error` message and offer "إعادة المحاولة".

Scale target: 2,000 documents / 200k chunks / 20 users on this single machine.

---

## 5. Search pipeline (`search.run`)

1. Normalize the query (rules in `docs/WORKER_API.md` §4). Detect language ar / en / mixed.
2. **Lexical list** — onebase full-text search over `chunks.norm` (top 60).
3. **Dense lists** — for each active embedding model: worker embeds the query (task `"query"`), then onebase
   `vectorSearch` gives top 60 chunk ids with cosine scores.
4. **Scope** — `collectionId` or `docId` restricts the candidate set (index filters where onebase supports
   them, otherwise post-filter with backfill).
5. **Fuse** — Reciprocal Rank Fusion, k = 60, across all lists. A model that is unavailable is skipped and
   reported in `degraded`.
6. **Rerank** — top 30 fused candidates go to the worker reranker (if active); final order is rerank score
   descending, ties broken by fused rank.
7. **Present** — snippet with highlight offsets, grouped by document (`documents[]` ordered by their best
   hit; `hits[]` inside ordered by page/ordinal), citations `[R1]…` assigned in hit order.
8. **History** — the query is recorded in `searches` unless `saveHistory:false`.

Must degrade gracefully: worker down → lexical-only results with `degraded:["worker_down"]`.

---

## 13. Auth and security

- Password auth through onebase (`authTables` + `auth.config.ts`). The first account to sign up is the
  library **owner** (role `"owner"`), later accounts are `"member"`. Sign-up closes once the owner exists,
  until the owner reopens it in settings.
- Every query, mutation, action and MCP tool checks a signed-in user and scopes rows by visibility.
- Documents, conversations, reports and searches belong to their creator. Conversations, reports and
  searches are private to their owner; documents are visible to all members. Private documents
  (`visibility:"private"`) are owner-only (P1).
- MCP: onebase `/mcp` with API keys / OAuth as onebase provides (VERIFY in `~/code/onebase/docs/mcp.md`).
  Scopes: `read` (everything read-only), `write` (add documents, links, collections), `agent`
  (`ask_library`, `generate_report`).
- The worker binds 127.0.0.1 only and requires `X-Worker-Token`. URL ingestion blocks private and loopback
  addresses unless `allowPrivateUrls` is on (SSRF). Uploads capped at 100 MB. All data access goes through
  onebase queries (no string-built SQL). File downloads use onebase signed storage URLs, never raw disk paths.
- LLM providers receive only document text needed for the task; API keys live in env only.

---

## 15. Operations

Env file: `~/code/maktaba/.env.local` (name VERIFY against onebase docs — `.env.local` or `onebase env set`):

```
PORT=8791
WORKER_URL=http://127.0.0.1:8796
WORKER_TOKEN=<64 hex chars>
LLM_PROVIDERS=[{"id":"lmstudio","label":"محلي · LM Studio","baseUrl":"http://127.0.0.1:1235/v1","apiKey":"lm-studio",
  "models":[{"id":"qwen/qwen4-35b-a3b","label":"Qwen4 35B A3B (محلي)"},{"id":"lfm3-omni-2b","label":"LFM3 Omni 2B (محلي سريع)"}]}]
LLM_DEFAULT_MODEL=qwen/qwen4-35b-a3b
DEFAULT_WATCHED_FOLDER=~/Documents/مكتبة
```

- Data dir: `~/code/maktaba/data/` (git-ignored). Default shared folder `~/Documents/مكتبة` is created on first
  run and watched by default; the user can change it in settings.
- `scripts/start.sh` starts worker + app (systemd-run user units `maktaba-worker`, `maktaba-app`), waits for
  health, prints the URL. `scripts/stop.sh`, `scripts/status.sh` do what their names say.
- `scripts/seed_demo.sh` adds 12–20 public-domain Arabic sample documents to the watched folder for a first tour.

---

## 16. Quality gates (the whole build is judged on these)

Arabic retrieval, on a held-out Arabic question set over real Arabic PDFs (tashkeel-free MSA):

- Recall@5 ≥ 0.85 and nDCG@10 ≥ 0.70 for the default model set.
- Arabic query finding an English passage (and the reverse) ≥ 0.70 recall@5.
- Mixed Arabic-English query with product names and numbers works (digits normalized).
- OCR fallback returns readable Arabic for a scanned page (manual spot check, no broken letter order).

Product:

- Upload PDF → searchable in under 60 s for a 30-page text PDF.
- Search p50 latency under 1.2 s with rerank on (local), under 250 ms without.
- Ask: every factual sentence carries `[R#]`; the refs resolve to real chunks; "no evidence" path works.
- MCP: `search_library` and `ask_library` return from a generic MCP client.
- UI: no horizontal overflow at 360 / 768 / 1440 widths; keyboard-only search works; empty, loading,
  error and RTL/LTR mixed states all designed.
- No console errors. No placeholder copy. No external network requests at runtime.

---

## 17. Priorities

- **P0 (this build):** everything in §0, for PDF / DOCX / PPTX / XLSX / HTML / MD / TXT / images (OCR),
  plus watched folder, URL fetch, pasted notes, MCP tools, reports with Markdown + HTML export, history,
  settings, auth, scripts, tests.
- **P1 (after P0 is verified):** figures gallery per document, collection digest, library overview digest,
  dark theme, mobile layout polish, DOCX export of reports.
- **P2 (documented, not built):** multimodal captions, audio transcription, public share links, timeline,
  Hijri dates, highlight inside PDF viewer.

---

## 18. Working rules for builders

1. Read the docs for your area first. For onebase read the relevant files in `~/code/onebase/docs/` and at
   least two examples before writing backend code; never guess an API that the docs can confirm.
2. Verify with real runs. Every claim in your final report must be backed by something you executed.
3. Keep tool output small; log to `.logs/` and read only what you need.
4. Prefer the simplest thing that meets the contract. No speculative abstractions.
5. Stay inside your ownership area and ports. Do not touch other projects, do not kill processes you did
   not start, do not write files to the home directory.
6. Finish P0 before polishing. If you run out of budget, stop at a working state and report precisely what
   is done, what is verified, and what is missing.
