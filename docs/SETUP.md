# Setup

Maktaba has three parts: the **web app** (`web/`, React), the **backend** (`onebase/`, onebase functions on
port 8791) and the **worker** (`worker/`, Python: Docling parsing, embeddings, reranking, scan OCR on port
8796). A chat model comes from any OpenAI-compatible server (LM Studio, vLLM, Ollama, or a hosted API).

## What works today (2026-12-16)

| Part | State |
|---|---|
| Web app | Complete. Runs against the real backend or the mock. |
| Mock backend (`.mock/server.ts`) | Complete stand-in with the sample library, used to build and try the UI. |
| Backend (`onebase/`) | **Built.** Accounts, settings, documents and ingest, hybrid search, Ask agent, reports, graph and links, history, watched folders, health. Tested end to end against fakes (`tests/e2e/backend.ts`). |
| Worker (`worker/`) | **Built.** HTTP API (`/health`, `/v1/config`, `/v1/embed`, `/v1/rerank`, `/v1/parse`, `/v1/jobs`), Docling parsing with Granite for scans, EmbeddingGemma + BGE-M3 + Qwen3 reranker on the GPU. Tested end to end with the backend. |
| MCP | **Built.** 13 tools at `/mcp`, OAuth consent at `/connect`, API keys in Settings. Tested with a key and with the full OAuth flow. |
| `scripts/start.sh`, `stop.sh`, `status.sh`, `seed_demo.sh` | **Not written** (ARCHITECTURE §15). |

The whole app runs: backend + real worker + any OpenAI-compatible model server. For a machine without a GPU or a
model server, `tests/fakes/` has a fake worker and a fake model.

## Requirements

- Linux or macOS. Bun 1.4+ (`curl -fsSL https://bun.sh/install | bash`).
- onebase: installed by `bun install` from GitHub (`package.json` pins `github:abdullah-bl/onebase` to a tested commit; bump the hash to upgrade).
- Python 3.12–3.13 and [uv](https://docs.astral.sh/uv/) for the worker.
- An NVIDIA GPU with CUDA 13 for the worker models (CPU works for small embedders only; scan OCR needs the GPU
  or a vLLM server).
- A chat model server, for example LM Studio with `qwen/qwen4-35b-a3b` loaded.

## 1. Try the UI now (mock backend)

```bash
bun install
```

```bash
bun --watch .mock/server.ts
```

In a second terminal:

```bash
bunx --bun vite web --host 127.0.0.1 --port 5173
```

Open http://127.0.0.1:5173. The first account you create becomes the owner. The mock keeps everything in
memory: restarting it forgets accounts and uploads. To try Ask and model discovery, run a model server on
`http://127.0.0.1:1235/v1` (LM Studio's server port set to 1235), or change the provider address in
Settings → نموذج اللغة → المزوّدون and press «اكتشف النماذج من الخادم».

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

## 4. Backend

```bash
bun run codegen && bun run typecheck && bun test
```

```bash
bun run dev
```

The backend listens on 8791 and reads `.env.local`. Point the web app at it instead of the mock:

```bash
MAKTABA_BACKEND=http://127.0.0.1:8791 bunx --bun vite web
```

Long parses run inside one queued action; raise `ONEBASE_ACTION_TIMEOUT` (default 10 minutes) in `.env.local`
for very large scanned PDFs, e.g. `ONEBASE_ACTION_TIMEOUT=45m`.

### Without the worker or a model (fakes)

`tests/fakes/fake-worker.ts` answers the worker API with hashed embeddings, word-overlap reranking and a simple
text/PDF/HTML parser; `tests/fakes/fake-llm.ts` is a scripted OpenAI-compatible model that searches, reads and
answers with citations. Enough to run every screen and `tests/e2e/backend.ts`:

```bash
bun tests/fakes/fake-worker.ts 8796
```

```bash
bun tests/fakes/fake-llm.ts 1235
```

```bash
WORKER_URL=http://127.0.0.1:8796 LLM_DEFAULT_MODEL=fake/librarian-1 LLM_PROVIDERS='[{"id":"fake","label":"Fake","baseUrl":"http://127.0.0.1:1235/v1","models":[{"id":"fake/librarian-1"}]}]' bunx onebase dev --port 8791 --data /tmp/maktaba-e2e
```

```bash
bun tests/e2e/backend.ts
```

The e2e script expects an empty data folder: its first account becomes the owner.

## 5. Connect an agent over MCP

The MCP server is `http://127.0.0.1:8791/mcp` (also proxied by the Vite dev server). Two ways in:

- **OAuth:** add the URL to the agent, for example
  `claude mcp add --transport http maktaba http://127.0.0.1:8791/mcp`. The agent opens `/connect` in your
  browser; sign in, check the redirect host, untick what it should not do, press «اسمح».
- **API key:** Settings → الوكلاء (MCP) → «أنشئ مفتاح API». The key is shown once; send it as
  `Authorization: Bearer ob_mcpk_…`.

Scopes: `read` (search, read, graph, reports), `write` (add documents, link them), `agent` (ask the library,
write reports; uses the language model). Tools run as the approving user and see only what that user sees.
Disconnect an agent or delete a key from the same Settings tab.

## Accounts and sign-in

Sign-in is email and password, all local. The first account becomes the owner; sign-up then closes until the
owner reopens it. Auth stays on even for one user, because MCP agents and API keys act as a user, and
documents can be private to their owner.
