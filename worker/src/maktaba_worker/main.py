"""The worker's HTTP API (docs/WORKER_API.md §1).

    uvicorn maktaba_worker.main:app --host 127.0.0.1 --port 8796

``/health`` is open; everything else needs ``X-Worker-Token``. Errors use the envelope in errors.py.
Parse jobs run on the parse queue (one Docling converter per thread); embed and rerank on the embed queue.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Literal

from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import vlm_ocr
from .config import (
    JOB_TTL_S, MAX_FILE_BYTES, MAX_RERANK_CANDIDATES, MAX_RERANK_CHARS, MAX_SYNC_BYTES, MAX_TEXTS_PER_EMBED,
    MODELS, OCR_MODELS, WORKER_VERSION, Settings, detect_ocr_engines, load_settings,
)
from .errors import WorkerError, invalid_request, not_configured, timed_out, too_large, unauthorized
from .models import Registry
from .parse import ParseOptions, Progress, kind_of, parse

log = logging.getLogger("maktaba_worker")


@dataclass
class Job:
    id: str
    progress: Progress = field(default_factory=Progress)
    status: str = "queued"                    # queued | running | done | error
    result: dict | None = None
    error: str | None = None
    finished_at: float | None = None


class State:
    def __init__(self, settings: Settings, registry: Registry | None = None) -> None:
        from .queue import JobQueue

        self.settings = settings
        self.started = time.time()
        self.registry = registry or Registry(settings, MODELS)
        self.parse_q = JobQueue("parse", settings.parse_concurrency, timeout_s=settings.parse_timeout_s)
        self.embed_q = JobQueue("embed", settings.embed_concurrency, timeout_s=120.0)
        self.jobs: dict[str, Job] = {}
        self.tasks: set[asyncio.Task] = set()

    def sweep_jobs(self) -> None:
        now = time.time()
        for k in [k for k, j in self.jobs.items() if j.finished_at and now - j.finished_at > JOB_TTL_S]:
            del self.jobs[k]


def gpu_name() -> str | None:
    try:
        import torch

        return torch.cuda.get_device_name(0) if torch.cuda.is_available() else None
    except Exception:  # noqa: BLE001
        return None


# ---------------------------------------------------------------------------------- request bodies


class EmbedBody(BaseModel):
    model: str
    texts: list[str] = Field(min_length=1)
    task: Literal["query", "document"] = "document"


class Candidate(BaseModel):
    ref: str
    text: str
    title: str | None = None


class RerankBody(BaseModel):
    model: str
    query: str = Field(min_length=1)
    candidates: list[Candidate]


# ------------------------------------------------------------------------------------------- app


def create_app(settings: Settings | None = None, registry: Registry | None = None, preload: bool = True) -> FastAPI:
    settings = settings or load_settings()
    state = State(settings, registry)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if not settings.token:
            log.warning("WORKER_TOKEN is not set: every endpoint but /health answers 503")
        if preload:
            state.registry.preload()
        yield
        state.parse_q.shutdown()
        state.embed_q.shutdown()

    app = FastAPI(title="Maktaba worker", version=WORKER_VERSION, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.worker = state

    @app.middleware("http")
    async def auth(request: Request, call_next):
        if request.url.path != "/health":
            if not settings.token:
                return _error(not_configured())
            given = request.headers.get("x-worker-token", "")
            if not hmac.compare_digest(given.encode(), settings.token.encode()):
                return _error(unauthorized())
        return await call_next(request)

    @app.exception_handler(WorkerError)
    async def on_worker_error(_: Request, exc: WorkerError):
        return _error(exc)

    @app.exception_handler(RequestValidationError)
    async def on_validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(x) for x in first.get("loc", []) if x != "body")
        return _error(invalid_request(f"{where or 'body'}: {first.get('msg', 'invalid')}"))

    @app.exception_handler(Exception)
    async def on_crash(_: Request, exc: Exception):
        log.exception("unhandled error")
        return _error(WorkerError(500, "unavailable", f"internal error: {type(exc).__name__}"))

    # --------------------------------------------------------------------------------- endpoints

    @app.get("/health")
    async def health():
        models = state.registry.status()
        ocr_id = settings.vlm_ocr_model
        if settings.scan_ocr == "granite" and ocr_id in OCR_MODELS:
            eng = vlm_ocr._engine
            models[ocr_id] = {"loaded": bool(eng and eng.loaded), "kind": "ocr"}
        return {"ok": True, "version": WORKER_VERSION, "gpu": gpu_name(), "uptime_s": round(time.time() - state.started),
                "models": models, "queue": {"parse": state.parse_q.stats(), "embed": state.embed_q.stats()}}

    @app.get("/v1/config")
    async def config():
        reg = state.registry
        loaded = {k for k, v in reg.status().items() if v["loaded"]}
        engines = detect_ocr_engines()
        if settings.scan_ocr != "granite":
            engines = [e for e in engines if e != "granite"]
        return {
            "embedModels": [{"id": s.id, "label": s.label, "dimensions": s.dimensions, "maxTokens": s.max_tokens,
                             "loaded": s.id in loaded, "langs": list(s.langs), "prompts": s.prompts}
                            for s in reg.enabled("embed")],
            "rerankers": [{"id": s.id, "label": s.label, "maxTextTokens": s.max_tokens, "loaded": s.id in loaded}
                          for s in reg.enabled("rerank")],
            "ner": {"id": None, "loaded": False},
            "parse": {"doclingVersion": _docling_version(), "ocrEngines": engines, "maxSyncBytes": MAX_SYNC_BYTES},
            "limits": {"maxTextsPerEmbed": MAX_TEXTS_PER_EMBED, "maxRerankCandidates": MAX_RERANK_CANDIDATES},
        }

    @app.post("/v1/embed")
    async def embed(body: EmbedBody):
        if len(body.texts) > MAX_TEXTS_PER_EMBED:
            raise invalid_request(f"at most {MAX_TEXTS_PER_EMBED} texts per call", status=413)
        spec = MODELS.get(body.model)

        def run():
            model = state.registry.get(body.model, "embed")
            return model.encode([t or " " for t in body.texts], body.task), model.dimensions

        (vectors, truncated), dims = await state.embed_q.run(run)
        if spec and spec.dimensions and dims != spec.dimensions:
            log.warning("%s returned %d dimensions, registry says %d", body.model, dims, spec.dimensions)
        return {"model": body.model, "dimensions": dims, "truncated": truncated, "vectors": vectors}

    @app.post("/v1/rerank")
    async def rerank(body: RerankBody):
        if len(body.candidates) > MAX_RERANK_CANDIDATES:
            raise invalid_request(f"at most {MAX_RERANK_CANDIDATES} candidates per call", status=413)
        if not body.candidates:
            return {"model": body.model, "scores": []}
        docs = [(f"{c.title}\n{c.text}" if c.title else c.text)[:MAX_RERANK_CHARS] for c in body.candidates]

        def run():
            return state.registry.get(body.model, "rerank").score(body.query, docs)

        scores = await state.embed_q.run(run)
        ranked = sorted(({"ref": c.ref, "score": round(float(s), 6)} for c, s in zip(body.candidates, scores)),
                        key=lambda x: -x["score"])
        return {"model": body.model, "scores": ranked}

    @app.post("/v1/parse")
    async def parse_endpoint(file: UploadFile = File(...), options: str | None = Form(None)):
        opts = _parse_options(options)
        filename = file.filename or "file"
        kind_of(filename, file.content_type or "")               # 415 before reading a large body
        data = await file.read(MAX_FILE_BYTES + 1)
        if len(data) > MAX_FILE_BYTES:
            raise too_large(MAX_FILE_BYTES)
        job = Job(uuid.uuid4().hex)
        if len(data) <= MAX_SYNC_BYTES:
            job.status = "running"
            return await _run_parse(state, job, data, filename, file.content_type or "", opts, raise_errors=True)
        state.sweep_jobs()
        state.jobs[job.id] = job
        task = asyncio.create_task(_run_parse(state, job, data, filename, file.content_type or "", opts))
        state.tasks.add(task)
        task.add_done_callback(state.tasks.discard)
        return JSONResponse({"jobId": job.id}, status_code=202)

    @app.get("/v1/jobs/{job_id}")
    async def job_status(job_id: str):
        state.sweep_jobs()
        job = state.jobs.get(job_id)
        if job is None:
            raise WorkerError(404, "invalid_request", "unknown or expired job")
        out: dict[str, Any] = {"jobId": job.id, "status": job.status, "stage": job.progress.stage,
                               "progress": job.progress.progress}
        if job.status == "done":
            out["result"] = job.result
        if job.status == "error":
            out["error"] = job.error
        return out

    return app


async def _run_parse(state: State, job: Job, data: bytes, filename: str, content_type: str, opts: ParseOptions,
                     raise_errors: bool = False):
    def work():
        job.status = "running"
        return parse(data, filename, content_type, state.settings, opts, job.progress)

    try:
        result = await asyncio.wait_for(state.parse_q.run(work), state.settings.parse_timeout_s + 60)
    except asyncio.TimeoutError:
        err: WorkerError = timed_out("parse", state.settings.parse_timeout_s)
        _fail(job, err.message)
        if raise_errors:
            raise err from None
        return None
    except WorkerError as exc:
        _fail(job, exc.message)
        if raise_errors:
            raise
        return None
    except Exception as exc:  # noqa: BLE001
        log.exception("parse failed")
        _fail(job, f"parse failed: {type(exc).__name__}: {exc}"[:300])
        if raise_errors:
            raise WorkerError(422, "parse_failed", job.error or "parse failed") from None
        return None
    job.status, job.result, job.finished_at = "done", result, time.time()
    return result


def _fail(job: Job, message: str) -> None:
    job.status, job.error, job.finished_at = "error", message, time.time()


def _parse_options(raw: str | None) -> ParseOptions:
    if not raw:
        return ParseOptions()
    try:
        data = json.loads(raw)
    except ValueError:
        raise invalid_request("options must be JSON") from None
    ocr = data.get("ocr") or "auto"
    if ocr not in ("auto", "force", "off"):
        raise invalid_request("options.ocr must be auto, force or off")
    hint = data.get("langHint")
    return ParseOptions(ocr=ocr, lang_hint=hint if hint in ("ar", "en") else None)


def _error(exc: WorkerError) -> JSONResponse:
    return JSONResponse(exc.envelope(), status_code=exc.status)


def _docling_version() -> str | None:
    from importlib.metadata import PackageNotFoundError, version

    try:
        return version("docling")
    except PackageNotFoundError:
        return None


def _configure_logging() -> None:
    import os

    logging.basicConfig(level=os.environ.get("WORKER_LOG_LEVEL", "info").upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")


_configure_logging()
app = create_app()
