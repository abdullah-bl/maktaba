"""Embedding and reranking models (docs/WORKER_API.md §1, §3).

Models load on first use or in the background at start-up (``Settings.load_models``); ``/health`` reports
``loaded`` per model. Each model has its own lock so two requests never load it twice. The factories are
swappable so offline tests run without weights or a GPU.
"""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Protocol

from .config import ModelSpec, Settings

log = logging.getLogger("maktaba_worker.models")

RERANK_INSTRUCT = "Given a search query in Arabic or English, judge whether the passage answers it."
_RERANK_PREFIX = (
    "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct "
    'provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n'
)
_RERANK_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
EMBED_BATCH = 16
RERANK_BATCH = 8


class Embedder(Protocol):
    dimensions: int

    def encode(self, texts: list[str], task: str) -> tuple[list[list[float]], list[int]]: ...


class Reranker(Protocol):
    def score(self, query: str, docs: list[str]) -> list[float]: ...


def resolve_device(device: str) -> str:
    if device != "auto":
        return device
    try:
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except ImportError:
        return "cpu"


class StEmbedder:
    """Sentence-Transformers model with the registry's prompts; vectors L2-normalised."""

    def __init__(self, spec: ModelSpec, device: str) -> None:
        import torch
        from sentence_transformers import SentenceTransformer

        kwargs: dict[str, Any] = {}
        if device == "cuda":
            kwargs["model_kwargs"] = {"torch_dtype": torch.bfloat16 if spec.id != "embeddinggemma" else torch.float32}
        self.spec = spec
        self.model = SentenceTransformer(spec.repo, device=device, **kwargs)
        if spec.max_tokens:
            self.model.max_seq_length = min(spec.max_tokens, self.model.max_seq_length or spec.max_tokens)
        self.dimensions = int(self.model.get_sentence_embedding_dimension() or spec.dimensions)
        self.prompts = getattr(self.model, "prompts", {}) or {}

    def _prompt(self, task: str) -> tuple[str | None, str]:
        """(Sentence-Transformers prompt name, literal prefix): the name wins when the model ships it."""
        name = self.spec.st_prompt_query if task == "query" else self.spec.st_prompt_document
        if name and name in self.prompts:
            return name, ""
        return None, self.spec.prompt_query if task == "query" else self.spec.prompt_document

    def encode(self, texts: list[str], task: str) -> tuple[list[list[float]], list[int]]:
        name, prefix = self._prompt(task)
        inputs = [prefix + t for t in texts]
        limit = self.model.max_seq_length
        tok = self.model.tokenizer
        prompt_len = len(tok(self.prompts[name])["input_ids"]) if name else 0
        lengths = [len(ids) + prompt_len for ids in tok(inputs, add_special_tokens=True)["input_ids"]]
        truncated = [i for i, n in enumerate(lengths) if n > limit]
        vecs = self.model.encode(inputs, prompt_name=name, batch_size=EMBED_BATCH, normalize_embeddings=True,
                                 convert_to_numpy=True, show_progress_bar=False)
        return [v.astype(float).tolist() for v in vecs], truncated


class QwenReranker:
    """Qwen3-Reranker, official yes/no prompt; score = P(yes) in 0..1."""

    def __init__(self, spec: ModelSpec, device: str) -> None:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self.device = device
        self.max_length = spec.max_tokens or 2048
        self.tok = AutoTokenizer.from_pretrained(spec.repo, padding_side="left")
        dtype = torch.bfloat16 if device == "cuda" else torch.float32
        self.model = AutoModelForCausalLM.from_pretrained(spec.repo, dtype=dtype).to(device).eval()
        self.yes = self.tok.convert_tokens_to_ids("yes")
        self.no = self.tok.convert_tokens_to_ids("no")
        self.suffix_ids = self.tok(_RERANK_SUFFIX, add_special_tokens=False)["input_ids"]

    def _inputs(self, query: str, docs: list[str]):
        """Truncate the pair text, never the suffix: the score is read at the last position."""
        body = [f"{_RERANK_PREFIX}<Instruct>: {RERANK_INSTRUCT}\n<Query>: {query}\n<Document>: {d}" for d in docs]
        enc = self.tok(body, padding=False, truncation=True, add_special_tokens=False,
                       max_length=self.max_length - len(self.suffix_ids))
        ids = [x + self.suffix_ids for x in enc["input_ids"]]
        return self.tok.pad({"input_ids": ids}, padding=True, return_tensors="pt").to(self.device)

    def score(self, query: str, docs: list[str]) -> list[float]:
        import torch

        out: list[float] = []
        with torch.inference_mode():
            for i in range(0, len(docs), RERANK_BATCH):
                logits = self.model(**self._inputs(query, docs[i:i + RERANK_BATCH])).logits[:, -1, :]
                pair = torch.stack([logits[:, self.no], logits[:, self.yes]], dim=1).float()
                out += torch.softmax(pair, dim=1)[:, 1].tolist()
        return out


Factory = Callable[[ModelSpec, str], Any]
FACTORIES: dict[str, Factory] = {"embed": StEmbedder, "rerank": QwenReranker}


@dataclass
class Slot:
    spec: ModelSpec
    model: Any = None
    error: str | None = None
    loading: bool = False
    load_s: float | None = None


class Registry:
    """Loaded models by id. ``get`` loads on demand; ``preload`` loads ``settings.load_models`` in a thread."""

    def __init__(self, settings: Settings, specs: dict[str, ModelSpec], factories: dict[str, Factory] | None = None) -> None:
        self.settings = settings
        self.device = resolve_device(settings.device)
        self.factories = factories or FACTORIES
        self.slots = {k: Slot(v) for k, v in specs.items() if v.kind in ("embed", "rerank")}
        self._locks = {k: threading.Lock() for k in self.slots}

    def enabled(self, kind: str) -> list[ModelSpec]:
        ids = self.settings.enabled_models
        return [s.spec for k, s in self.slots.items() if s.spec.kind == kind and k in ids]

    def get(self, model_id: str, kind: str):
        from .errors import model_not_found, unavailable

        slot = self.slots.get(model_id)
        if slot is None or slot.spec.kind != kind or model_id not in self.settings.enabled_models:
            raise model_not_found(model_id, "embedding" if kind == "embed" else "rerank")
        if slot.model is not None:
            return slot.model
        with self._locks[model_id]:
            if slot.model is None:
                slot.loading, slot.error = True, None
                started = time.perf_counter()
                try:
                    slot.model = self.factories[kind](slot.spec, self.device)
                    slot.load_s = round(time.perf_counter() - started, 1)
                    log.info("loaded %s (%s) on %s in %.1fs", model_id, slot.spec.repo, self.device, slot.load_s)
                except Exception as exc:  # noqa: BLE001
                    slot.error = f"{type(exc).__name__}: {exc}"[:300]
                    log.error("could not load %s: %s", model_id, slot.error)
                    raise unavailable(model_id, slot.error) from None
                finally:
                    slot.loading = False
        return slot.model

    def preload(self) -> threading.Thread:
        def run() -> None:
            for model_id in self.settings.load_models:
                slot = self.slots.get(model_id)
                if slot is not None:
                    try:
                        self.get(model_id, slot.spec.kind)
                    except Exception:  # noqa: BLE001 - recorded in slot.error, reported by /health
                        pass

        t = threading.Thread(target=run, name="mw-preload", daemon=True)
        t.start()
        return t

    def status(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for k, s in self.slots.items():
            if k not in self.settings.enabled_models:
                continue
            entry: dict[str, Any] = {"loaded": s.model is not None, "kind": s.spec.kind}
            if s.loading:
                entry["loading"] = True
            if s.error:
                entry["error"] = s.error
            out[k] = entry
        return out
