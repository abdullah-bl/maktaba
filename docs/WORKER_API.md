# Worker HTTP API + models + Arabic text rules

The worker is a local Python service (FastAPI) that owns every ML model: Docling v2 parsing, embedding
models, the reranker, and NER (optional). onebase never loads a model itself; it calls this service.

- Bind `127.0.0.1:8796` only.
- Every request carries `X-Worker-Token: <WORKER_TOKEN>`; anything else gets `401`.
- Errors: `{"error": {"code": "...", "message": "..."}}`.
- The GPU is shared. Parse jobs run with concurrency 2 (one Docling pipeline instance per slot — the
  pipelines are not thread-safe). Embedding and rerank requests go through an async queue (max 3 concurrent
  embedding jobs). Texts longer than the model's token limit are truncated and flagged.
- Model ids are stable slugs. `config.json` maps slug → HF repo, but the slugs below are the contract.

---

## 1. Endpoints

### `GET /health`
No auth. `{"ok": true, "version": "0.1.0", "gpu": "NVIDIA GB10", "uptime_s": 123,
"models": {"<model-id>": {"loaded": true, "kind": "embed|rerank|parse"}, ...},
"queue": {"parse": {"queued": 0, "running": 1}, "embed": {"queued": 0, "running": 0}}}`

### `GET /v1/config` (auth)
```json
{"embedModels":[{"id":"embeddinggemma","label":"EmbeddingGemma 300M","dimensions":768,"maxTokens":2048,"loaded":true,
                 "langs":["ar","en","multilingual"],"prompts":{"query":"...","document":"..."}}],
 "rerankers":[{"id":"qwen3-reranker-0.6b","label":"Qwen3 Reranker 0.6B","maxTextTokens":2048,"loaded":true}],
 "ner":{"id":null,"loaded":false},
 "parse":{"doclingVersion":"2.159.0","ocrEngines":["easyocr"],"maxSyncBytes":26214400},
 "limits":{"maxTextsPerEmbed":64}}
```

### `POST /v1/embed` (auth)
Request: `{"model": "embeddinggemma", "texts": ["...", "..."], "task": "query" | "document"}`
(task defaults to `"document"`). Max 64 texts per call.
Response: `{"model": "embeddinggemma", "dimensions": 768, "truncated": [2, 5],
"vectors": [[...], ...]}` — vectors L2-normalised, same order as `texts`; `truncated` lists indexes of
texts that were cut.

### `POST /v1/rerank` (auth)
Request: `{"model": "qwen3-reranker-0.6b", "query": "...", "candidates": [{"ref": "R1", "text": "...", "title": "optional doc title"}, ...]}`
(max 40 candidates, 8k chars each).
Response: `{"model": "qwen3-reranker-0.6b", "scores": [{"ref": "R1", "score": 0.93}, ...]}` sorted by score desc.
Scores are in 0..1 (preference-normalised), comparable across queries.

### `POST /v1/parse` (auth, multipart)
Fields: `file` (bytes), `options` (JSON string, optional): `{"ocr": "auto" | "force" | "off", "langHint": "ar" | "en" | null}`.
- Up to 25 MB: synchronous, returns 200 with the result.
- Larger: returns `202 {"jobId": "..."}` immediately. Poll `GET /v1/jobs/{jobId}`.

`GET /v1/jobs/{id}` → `{"jobId": "...", "status": "queued" | "running" | "done" | "error", "stage": "layout",
"progress": 0.4, "result": {…}, "error": "…"}`. Done results are kept for 1 hour.

### Parse result
```json
{
 "title": "string | null",
 "kind": "pdf | docx | pptx | xlsx | html | md | txt | image",
 "language": "ar | en | mixed | other",
 "arRatio": 0.97,
 "pageCount": 12,
 "wordCount": 3456,
 "markdown": "whole document as Docling markdown, pages separated by '<!-- page: N -->' comments",
 "sections": [{"ordinal": 0, "level": 1, "title": "الباب الأول", "pageFrom": 1, "pageTo": 3}],
 "chunks": [{"ordinal": 0, "text": "...", "page": 1, "sectionPath": "الباب الأول › المقدمة",
             "kind": "text | table | caption | list | heading | abstract", "tokens": 120}],
 "tables": [{"index": 0, "page": 3, "caption": "جدول ١", "markdown": "| a | b |", "chunkOrdinal": 17}],
 "figures": [{"index": 0, "page": 4, "caption": "شكل ٢", "width": 800, "height": 600}],
 "warnings": ["ocr_low_confidence: pages 3,7", "truncated: page 40"],
 "meta": {"engine": "docling 2.159.0", "ocr": true, "ocrEngine": "easyocr", "elapsedMs": 9123,
          "producer": "Adobe PDF Library", "created": "2024-01-01"}
}
```

Rules:

- `chunks` is the unit of retrieval. Target 450–900 characters (roughly 120–250 tokens), hard max 1,200
  characters. Split on paragraph and sentence boundaries, never mid-sentence when avoidable. A heading is
  attached to the chunk(s) that follow it (also in `sectionPath`). Tables stay intact as one chunk when
  they fit, otherwise split by rows with the header row repeated. Overlapping context is carried by
  `sectionPath`, not by duplicating text.
- `markdown` keeps headings, lists and tables. Text order must follow reading order for Arabic
  (right-to-left paragraphs). **Test this on a real two-column Arabic PDF and a scanned Arabic PDF.**
- A scanned file (no text layer) gets OCR automatically. If OCR on Arabic pages is unreliable, report it in
  `warnings` rather than returning garbage silently.
- An image input is treated as a one-page scanned document.

### `POST /v1/entities` (auth, optional — implement only if §3.3 shows a model that works well on Arabic)
Request: `{"texts": ["...", "..."]}` → `{"model": "...", "entities": [[{"name": "...", "type": "person | org | place | concept | date | work", "start": 0, "end": 5}], ...]}`

---

## 2. Parsing with Docling v2

- Install the `docling` **2.x** line (latest 2.x on PyPI; 2.159.0 at the time of writing). Do not use 3.x.
- Use the standard pipeline for digital documents and enable OCR as a fallback for pages without a text
  layer. Pick an OCR engine that works on aarch64 with Arabic (verify by actually running it on an Arabic
  scan). Table structure recognition on.
- Known upstream problem: docling issue #3462 — mixed Arabic-English PDFs can produce wrong or reordered
  text. Build a regression test for this case (a PDF that mixes Arabic and English on the same page) and,
  if the output is wrong, add a documented mitigation (for example: detect affected pages, extract their
  text with pypdfium2 instead, or flag the page in `warnings`). Record what you found in `docs/MODELS.md`.
- Title detection: first heading of level 1 if present, else first non-empty line under 120 characters.
- **Scanned pages go to Granite Docling V2** (`worker/src/maktaba_worker/vlm_ocr.py`, decided 2026-12-15 after
  `docs/eval/granite-docling-v2-2b.md`: RapidOCR read nothing on an Arabic scan, Granite ~93 % of letters;
  on digital pages Docling's text layer is better). The parse pipeline must call
  `vlm_ocr.ocr_textless_pages(pdf, settings, MODELS, options.ocr)` first: it returns a `ScanOcr` with
  `docling_pages` (run Docling with `page_range` on those only) and Markdown + `warnings` + `meta` for the
  scanned pages; join both with `vlm_ocr.merge_markdown`. Image inputs use `vlm_ocr.ocr_image` (None = use
  Docling's OCR). Warnings it adds: `ocr_vlm` (always, spelling is normalised: no أ إ آ ى), `ocr_repaired`
  (broken DocLang tags balanced, structure kept), `ocr_malformed` (still unparseable, plain text kept), `ocr_low_confidence`, `ocr_fallback` (no GPU and no vLLM URL: Docling's OCR used instead).
  Settings: `WORKER_SCAN_OCR=granite|docling|off`, `WORKER_VLM_OCR_URL` (OpenAI-compatible vLLM server,
  e.g. `vllm serve ibm-granite/granite-docling-v2-2b`), `WORKER_VLM_OCR_SERVED_MODEL`, `WORKER_VLM_OCR_API_KEY`.
  Local mode lazy-loads the model on the first scan (~30 s, 5.2 GB GPU, 30–130 s per page).
  `/health` should list `granite-docling-v2-2b` with `kind: "ocr"` and `/v1/config` `parse.ocrEngines`
  includes `"granite"`.

---

## 3. Model lineup

### 3.1 Embedding models (several are active at once; the user chooses in settings)

| id | Model | Dimensions | Role |
|---|---|---|---|
| `embeddinggemma` | `google/embeddinggemma-300m-308m` (Sentence-Transformers) | 768 | mandatory default. Needs its prompts: `encode_query(..., prompt_name="query")`, `encode_document(..., prompt_name="document")` |
| `bge-m3` | `BAAI/bge-m3` (cached) | 1024 | mandatory default. Strong on Arabic retrieval, long context (8k) |
| `qwen3-embedding-4b` | `Qwen/Qwen3-Embedding-4B` (cached) | 2560 | optional, off by default (heavier) |
| `multilingual-e5-small` | `intfloat/multilingual-e5-small` (cached) | 384 | optional, off by default (fast CPU fallback) |

If `unsloth/embeddinggemma-2-GGUF` in the local cache turns out to be a usable EmbeddingGemma v2 model,
evaluate it as `embeddinggemma-2` and report; otherwise ignore it.

Add at most one more model if your evaluation finds a clearly better Arabic embedder that is small enough
(≤ 1B parameters). Document every candidate you tried.

### 3.2 Reranker
Default `qwen3-reranker-0.6b` (`Qwen/Qwen3-Reranker-0.6B`, cached). Use its official prompt format
(judge yes/no) with an instruction that covers Arabic and English. Score = probability of "yes".
If `BAAI/bge-reranker-v2-m3` is clearly better on the Arabic eval, add it as an alternative id and say so.

### 3.3 Entities (optional)
Try one Arabic-capable NER model (a GLiNER multilingual variant or a CAMeL AraBERT NER model). Keep it only
if it produces sensible entities on 5 Arabic test sentences of your own. Otherwise leave `ner: null` and
let the backend's LLM enrichment handle entities.

---

## 4. Arabic text rules (the backend applies the same rules in TypeScript — keep them identical)

**Normalization (`normalize`, used for lexical search and matching):**
1. NFKC. Map Arabic-Indic `٠-٩` (U+0660–0669) and Extended Arabic-Indic `۰-۹` (U+06F0–06F9) digits to ASCII.
2. Remove: tashkeel (U+064B–U+0652, U+0670), Quranic annotation marks (U+06D6–U+06ED), tatweel (U+0640),
   zero-width and bidi control characters (U+200B–U+200F, U+061C, U+202A–U+202E, U+2066–U+2069).
3. Unify letters: `أ إ آ ٱ → ا`, `ؤ → و`, `ئ → ي`, `ة → ه`, `ى → ي`, Persian `ک (U+06A9) → ك`.
4. Lowercase Latin. Drop every remaining character that is not a letter or digit. Collapse whitespace.

**Query rewriting (lexical search only):** for each Arabic term also try it without clitic prefixes
(`و`, `ف`, `ك`, `ب`, `ل`, `ال`, and combinations such as `وال`, `بال`, `فال`, `لل`). Terms under 3 characters
after stripping are dropped from the lexical query.

**What must not be normalized away:** Latin tokens, product names, numbers and dates, English acronyms —
they are kept verbatim (case-insensitive) so a query like "مواصفات GB10" works.

---

## 5. Arabic evaluation (required — the result decides the defaults)

Build `worker/eval/` with a small, repeatable Arabic retrieval benchmark and write results to
`docs/MODELS.md`:

1. A hand-made set of 10–15 real Arabic documents (varied: article, legal text, technical text, one with
   tables, one scanned, one mixed ar/en) and 30 questions whose answers are in known chunks.
   Generate documents with a local LLM only if you cannot source public-domain Arabic text; mark them as
   synthetic. Save them under `worker/eval/fixtures/`.
2. Optionally add one public MTEB Arabic subset (≤ 200 queries) if it downloads quickly.
3. For each model (and the RRF fusion of the two defaults, with and without rerank): Recall@5, nDCG@10,
   latency per query. Include cross-lingual cases (Arabic question → English chunk).
4. Targets: Recall@5 ≥ 0.85 and nDCG@10 ≥ 0.70 for the default set. If a target is missed, try one
   concrete improvement (chunk size, prompts, model swap), re-run, and report the numbers either way.

Time-box: the whole evaluation, including fixtures, must stay under 40 minutes of your effort.

---

## 6. Service packaging

- `worker/pyproject.toml` (uv project), code in `worker/src/maktaba_worker/`, tests in `worker/tests/`
  (`pytest`), offline tests must not need the GPU.
- Entry: `worker/run.sh` → runs `systemd-run --user --unit=maktaba-worker -p MemoryMax=64G --collect
  <venv>/bin/uvicorn maktaba_worker.main:app --host 127.0.0.1 --port 8796`, reading `WORKER_TOKEN` from
  `~/code/maktaba/.env.local`.
- Start-up order: serve `/health` immediately; load models in the background; report `loaded` per model.
- Log to stdout, concise. Never log document text at INFO level.
