# Setup

Maktaba is a **local data lake for AI agents** (contract v2, `docs/CONTRACT.md`). Three parts: the **web app**
(`web/`, React, built into `public/` and served by the backend), the **backend** (`onebase/`, port 8791,
bound to 127.0.0.1) and the **worker** (`worker/`, Python: Docling parsing, embeddings, reranking on port
8796). A local OpenAI-compatible model (LM Studio) is optional: it only suggests label taxonomies.

There are no accounts and no sign-in: access is this machine. Agents connect over MCP at `/mcp`.

## What works today (2026-12-20)

| Part | State |
|---|---|
| Backend | Sources (folder, upload, url, REST API, SQLite, PostgreSQL), scheduled incremental sync with run logs, schema inference, embeddings, classification, dataset links, hybrid search. `bun test` and `bun run e2e` pass. PostgreSQL not yet run against a real server. |
| Web app | Data map, sources + wizard, datasets, records, explore, labels, agents, settings. |
| MCP | 12 tools + a usage prompt at `/mcp` (HTTP, no auth, localhost only) and a stdio bridge. |
| Worker | Unchanged from v1. |
| Mock (`.mock/server.ts`) | v2 stand-in with Arabic sample data for UI work. |


## Requirements

- Linux or macOS. Bun 1.4+ (`curl -fsSL https://bun.sh/install | bash`).
- onebase: installed by `bun install` from GitHub (`package.json` pins `github:abdullah-bl/onebase` to a tested commit; bump the hash to upgrade).
- Python 3.12–3.13 and [uv](https://docs.astral.sh/uv/) for the worker.
- An NVIDIA GPU with CUDA 13 for the worker models (CPU works for small embedders only; scan OCR needs the GPU
  or a vLLM server).
- A chat model server, for example LM Studio with `qwen/qwen4-35b-a3b` loaded.

## 2. Environment (for the real backend and worker)

Copy `.env.example` to `.env.local` (onebase loads it) and fill it in:

```bash
cp .env.example .env.local && chmod 600 .env.local
```

| Key | Meaning |
|---|---|
| `PORT` | Backend port, `8791`. |
| `WORKER_URL` | `http://127.0.0.1:8796`. |
| `WORKER_TOKEN` | Shared secret between backend and worker: `openssl rand -hex 32`. |
| `LLM_PROVIDERS` | JSON list of providers: `[{"id":"lmstudio","label":"LM Studio","baseUrl":"http://127.0.0.1:1235/v1","apiKey":"","models":[]}]`. `models` may be empty: the owner fills it from Settings with «اكتشف النماذج». |
| `LLM_DEFAULT_MODEL` | Model id used until the owner picks one, e.g. `qwen/qwen4-35b-a3b`. |
| `DEFAULT_WATCHED_FOLDER` | Folder scanned for new files, default `~/Documents/مكتبة`. |

API keys for hosted providers stay in this file; the UI never shows them back.

## 3. Worker

```bash
cd worker && uv sync
```

```bash
cd worker && uv run pytest
```

Start it (a user systemd unit named `maktaba-worker`, reading `WORKER_*` and `HF_*` keys from `.env.local`; the
LLM keys are not passed on):

```bash
worker/run.sh
```

```bash
journalctl --user -u maktaba-worker -f
```

`worker/run.sh --fg` runs it in the terminal instead. `/health` answers at once; the default models load in the
background (about 20 s on the GB10) and `/health` shows `loaded: true` per model. Set `HF_HUB_OFFLINE=1` in
`.env.local` once the weights are cached.

OCR for pages without a text layer: Granite needs transformers 5.23+ and the GPU (or `WORKER_VLM_OCR_URL`).
Without it Docling's own OCR is used: EasyOCR reads Arabic, RapidOCR only Latin, and with neither the page is
skipped with an `ocr_unavailable` warning (the document is still added if other pages have text).

Model weights download from Hugging Face on first use (EmbeddingGemma needs you to accept its licence on
huggingface.co and `hf auth login`). Worker settings, all optional:

| Key | Default | Meaning |
|---|---|---|
| `WORKER_MODELS` | `embeddinggemma,bge-m3,qwen3-reranker-0.6b` | Models loaded at start; others load on first use. |
| `WORKER_DEVICE` | `auto` | `cuda` or `cpu`. |
| `WORKER_SCAN_OCR` | `granite` | Who reads pages without a text layer: `granite`, `docling` (its own OCR, no Arabic with RapidOCR) or `off`. |
| `WORKER_VLM_OCR_URL` | — | Use a vLLM server for scan OCR instead of loading the model in the worker, e.g. `http://127.0.0.1:8000/v1` after `vllm serve ibm-granite/granite-docling-v2-2b`. |
| `WORKER_PARSE_TIMEOUT` | `900` | Seconds per parse job. |

The scan OCR test loads the 2B model (about 2 minutes): `WORKER_GPU_TESTS=1 uv run pytest -m gpu`.

## 4. Backend and UI

```bash
bunx onebase codegen && bun run typecheck && bun test
```

```bash
bunx --bun vite build web
```

```bash
bun run dev
```

Open http://127.0.0.1:8791. The backend reads `.env.local` (`PORT=8791`, `WORKER_URL`, `ONEBASE_HOST=127.0.0.1`).
For UI work with hot reload, run `bunx --bun vite web` (proxies to the mock on 8797, or set
`MAKTABA_BACKEND=http://127.0.0.1:8791`).

Connector secrets (database URLs, API tokens) go in `.env.local` as `LAKE_SECRET_<NAME>=…`; a source stores only
the name. Restart the backend after adding one.

End to end with fakes (starts and stops its own fake worker 8798, fake LLM 1236, REST fake 8799 and backend 8791,
data in a temp folder):

```bash
bun run e2e
```

## 5. Connect an agent over MCP

```bash
claude mcp add --transport http maktaba http://127.0.0.1:8791/mcp
```

Or over stdio:

```bash
claude mcp add maktaba -- bun /home/abdullah/code/maktaba/scripts/mcp-stdio.ts
```

No keys: anything that can reach 127.0.0.1 on this machine can use it, and requests from a non-localhost
browser `Origin` are refused. The agent should call `describe_lake` first; the server's instructions and the
`how_to_use_maktaba` prompt explain the rest.
