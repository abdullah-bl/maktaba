"""Model registry and runtime settings of the Maktaba worker (docs/WORKER_API.md).

Model ids are stable slugs; ``worker/config.json`` maps slug -> HF repo (WORKER_API.md §1). The
built-in table below is the fallback when the file is missing; file entries override it by id.
"""
from __future__ import annotations

import importlib.util
import json
import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

WORKER_VERSION = "0.1.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8796

MAX_SYNC_BYTES = 25 * 1024 * 1024      # <= 25 MB parses synchronously, larger files become jobs
MAX_FILE_BYTES = 256 * 1024 * 1024     # hard ceiling for uploads (jobs included)
MAX_TEXTS_PER_EMBED = 64
MAX_RERANK_CANDIDATES = 40
MAX_RERANK_CHARS = 8_000
PARSE_CONCURRENCY = 2                  # one Docling pipeline per slot
EMBED_CONCURRENCY = 3                  # max concurrent embedding (and rerank) jobs
JOB_TTL_S = 3600                       # finished parse jobs are kept for 1 hour

REPO_ROOT = Path(__file__).resolve().parents[3]                 # ~/code/maktaba
WORKER_DIR = Path(__file__).resolve().parents[2]                # .../worker
DEFAULT_MODELS = "embeddinggemma,bge-m3,qwen3-reranker-0.6b"

log = logging.getLogger("maktaba_worker.config")


@dataclass(frozen=True)
class ModelSpec:
    """Static facts about one model id (the slug is the contract, the repo is not)."""

    id: str
    kind: str                 # embed | rerank | ocr
    label: str
    repo: str
    dimensions: int = 0
    max_tokens: int = 0
    langs: tuple[str, ...] = ()
    prompt_query: str = ""        # prompt text prepended to queries ("" = none)
    prompt_document: str = ""     # prompt text prepended to documents ("" = none)
    st_prompt_query: str | None = None     # Sentence-Transformers prompt name for queries
    st_prompt_document: str | None = None  # Sentence-Transformers prompt name for documents
    default: bool = False
    backend: str = "safetensors"
    notes: str = ""

    @property
    def prompts(self) -> dict[str, str]:
        return {"query": self.prompt_query, "document": self.prompt_document}


# EmbeddingGemma prompts: the model card's `task: search result | query: ` / `title: none | text: `.
# In the installed `config_sentence_transformers.json` their Sentence-Transformers names are
# `Retrieval-query` / `Retrieval-document` (there is no `query`/`document` key).
_GEMMA_QUERY = "task: search result | query: "
_GEMMA_DOCUMENT = "title: none | text: "


def _builtin_models() -> tuple[ModelSpec, ...]:
    return (
        ModelSpec(
            id="embeddinggemma",
            kind="embed",
            label="EmbeddingGemma 300M",
            repo="google/embeddinggemma-300m",
            dimensions=768,
            max_tokens=2048,
            langs=("ar", "en", "multilingual"),
            prompt_query=_GEMMA_QUERY,
            prompt_document=_GEMMA_DOCUMENT,
            st_prompt_query="Retrieval-query",
            st_prompt_document="Retrieval-document",
            default=True,
            notes="Prompts are mandatory: without them Arabic retrieval collapses (see docs/MODELS.md).",
        ),
        ModelSpec(
            id="bge-m3",
            kind="embed",
            label="BGE-M3",
            repo="BAAI/bge-m3",
            dimensions=1024,
            max_tokens=8192,
            langs=("ar", "en", "multilingual"),
            default=True,
        ),
        ModelSpec(
            id="qwen3-embedding-4b",
            kind="embed",
            label="Qwen3 Embedding 4B",
            repo="Qwen/Qwen3-Embedding-4B",
            dimensions=2560,
            max_tokens=8192,
            langs=("ar", "en", "multilingual"),
            prompt_query="Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ",
            default=False,
        ),
        ModelSpec(
            id="multilingual-e5-small",
            kind="embed",
            label="Multilingual E5 small",
            repo="intfloat/multilingual-e5-small",
            dimensions=384,
            max_tokens=512,
            langs=("ar", "en", "multilingual"),
            prompt_query="query: ",
            prompt_document="passage: ",
            default=False,
        ),
        ModelSpec(
            id="qwen3-reranker-0.6b",
            kind="rerank",
            label="Qwen3 Reranker 0.6B",
            repo="Qwen/Qwen3-Reranker-0.6B",
            max_tokens=2048,
            default=True,
        ),
        ModelSpec(
            id="granite-docling-v2-2b",
            kind="ocr",
            label="Granite Docling V2 2B",
            repo="ibm-granite/granite-docling-v2-2b",
            max_tokens=16384,
            langs=("ar", "en", "multilingual"),
            default=True,
            notes="Page-image OCR for pages without a text layer only; it normalises hamza and alif maqsura "
                  "(docs/eval/granite-docling-v2-2b.md). Needs transformers>=5.23. Lazy-loaded on the first scan.",
        ),
    )


def _spec_from_json(entry: dict) -> ModelSpec:
    """Build a ModelSpec from one ``config.json`` ``models`` entry (camelCase or snake_case keys).

    A key that the entry does not mention keeps the built-in value, so ``default: false`` in the
    file really turns a default model off.
    """
    base = {m.id: m for m in _builtin_models()}.get(entry.get("id"))
    fields: dict = {} if base is None else dict(base.__dict__)
    for key in ("id", "kind", "label", "repo", "dimensions", "max_tokens", "default", "backend", "notes"):
        camel = "".join(p.capitalize() if i else p for i, p in enumerate(key.split("_")))
        if key in entry:
            fields[key] = entry[key]
        elif camel in entry:
            fields[key] = entry[camel]
    if base is None:
        fields.setdefault("label", fields["id"])
        fields.setdefault("repo", fields["id"])
        fields.setdefault("kind", "embed")
    if "langs" in entry:
        langs = entry["langs"] or ()
        fields["langs"] = tuple(langs) if not isinstance(langs, str) else (langs,)
    prompts = entry.get("prompts")
    if prompts is not None:
        fields["prompt_query"] = prompts.get("query") or ""
        fields["prompt_document"] = prompts.get("document") or ""
    st = entry.get("stPromptNames")
    if st is not None:
        fields["st_prompt_query"] = st.get("query") or None
        fields["st_prompt_document"] = st.get("document") or None
    return ModelSpec(**fields)


def load_models(path: Path | None = None) -> dict[str, ModelSpec]:
    """The model registry: built-in slugs, overridden / extended by ``config.json`` (slug -> HF repo)."""
    path = path or Path(os.environ.get("WORKER_CONFIG_JSON") or WORKER_DIR / "config.json")
    models = {m.id: m for m in _builtin_models()}
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            overrides = {spec.id: spec for spec in (_spec_from_json(e) for e in data.get("models", []))}
        except (OSError, ValueError, TypeError, KeyError) as exc:
            log.warning("ignoring malformed model registry %s: %s", path, exc)
        else:
            models.update(overrides)
    return models


MODELS: dict[str, ModelSpec] = load_models()
EMBED_MODELS: dict[str, ModelSpec] = {k: v for k, v in MODELS.items() if v.kind == "embed"}
RERANKERS: dict[str, ModelSpec] = {k: v for k, v in MODELS.items() if v.kind == "rerank"}
OCR_MODELS: dict[str, ModelSpec] = {k: v for k, v in MODELS.items() if v.kind == "ocr"}
DEFAULT_OCR_MODEL = "granite-docling-v2-2b"

DEFAULT_EMBED_IDS = tuple(k for k, v in EMBED_MODELS.items() if v.default)


def _env_list(name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    return tuple(x.strip() for x in raw.split(",") if x.strip())


def detect_ocr_engines() -> list[str]:
    """OCR engines that are importable right now (cheap ``find_spec`` checks, no model loads)."""
    engines: list[str] = []
    if importlib.util.find_spec("transformers") and importlib.util.find_spec("pypdfium2"):
        engines.append("granite")      # page-image OCR (vlm_ocr.py); needs a GPU or WORKER_VLM_OCR_URL
    if importlib.util.find_spec("easyocr"):
        engines.append("easyocr")
    if importlib.util.find_spec("rapidocr") and importlib.util.find_spec("onnxruntime"):
        engines.append("rapidocr")
    if importlib.util.find_spec("pytesseract"):
        engines.append("tesseract")
    return engines


@dataclass
class Settings:
    host: str = os.environ.get("WORKER_HOST", DEFAULT_HOST)
    port: int = int(os.environ.get("WORKER_PORT", DEFAULT_PORT))
    token: str | None = None
    load_models: tuple[str, ...] = field(default_factory=tuple)   # loaded at start-up
    lazy_models: tuple[str, ...] = field(default_factory=tuple)   # loaded on first use
    device: str = os.environ.get("WORKER_DEVICE", "auto")         # auto | cuda | cpu
    ocr_engine: str = os.environ.get("WORKER_OCR_ENGINE", "auto")  # auto | easyocr | rapidocr (Docling's own OCR)
    # Pages with no text layer: "granite" = Granite Docling V2 page OCR (vlm_ocr.py), "docling" = Docling's
    # OCR engine above, "off" = leave them empty with a warning. Granite falls back to "docling" when it
    # cannot run here (no GPU and no WORKER_VLM_OCR_URL).
    scan_ocr: str = os.environ.get("WORKER_SCAN_OCR", "granite")
    vlm_ocr_model: str = os.environ.get("WORKER_VLM_OCR_MODEL", DEFAULT_OCR_MODEL)
    vlm_ocr_url: str | None = os.environ.get("WORKER_VLM_OCR_URL") or None            # vLLM: http://host:port/v1
    vlm_ocr_served_model: str | None = os.environ.get("WORKER_VLM_OCR_SERVED_MODEL") or None
    vlm_ocr_api_key: str | None = os.environ.get("WORKER_VLM_OCR_API_KEY") or None
    num_threads: int = int(os.environ.get("WORKER_THREADS", "16"))
    parse_concurrency: int = int(os.environ.get("WORKER_PARSE_CONCURRENCY", PARSE_CONCURRENCY))
    embed_concurrency: int = int(os.environ.get("WORKER_EMBED_CONCURRENCY", EMBED_CONCURRENCY))
    lazy_load: bool = os.environ.get("WORKER_LAZY_LOAD", "1") not in ("0", "false", "no")
    log_level: str = os.environ.get("WORKER_LOG_LEVEL", "info")
    parse_timeout_s: float = float(os.environ.get("WORKER_PARSE_TIMEOUT", "900"))
    max_pages: int = int(os.environ.get("WORKER_MAX_PAGES", "2000"))

    @property
    def enabled_models(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(self.load_models + self.lazy_models))


def load_settings() -> Settings:
    """Read settings from the environment. Never raises on a missing token: the service
    still serves ``/health`` and refuses everything else with 503 ``unavailable``."""
    settings = Settings()
    settings.token = os.environ.get("WORKER_TOKEN") or None
    requested = _env_list("WORKER_MODELS", DEFAULT_MODELS.split(","))
    known = [m for m in requested if m in MODELS]
    optional = [m for m in EMBED_MODELS if m not in known]
    settings.load_models = tuple(known)
    settings.lazy_models = tuple(optional) if settings.lazy_load else ()
    if settings.scan_ocr not in ("granite", "docling", "off"):
        log.warning("unknown WORKER_SCAN_OCR=%r, using 'granite'", settings.scan_ocr)
        settings.scan_ocr = "granite"
    if settings.vlm_ocr_model not in OCR_MODELS:
        log.warning("unknown WORKER_VLM_OCR_MODEL=%r, using %r", settings.vlm_ocr_model, DEFAULT_OCR_MODEL)
        settings.vlm_ocr_model = DEFAULT_OCR_MODEL
    return settings
