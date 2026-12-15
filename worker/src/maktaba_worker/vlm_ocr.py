"""OCR for pages without a text layer, with Granite Docling V2 (docs/eval/granite-docling-v2-2b.md).

Digital pages stay on Docling: its text layer is exact, while Granite rewrites Arabic spelling (it never
writes أ إ آ ى). Scanned pages come here: Docling's auto OCR read nothing on an Arabic scan, Granite ~93 %
of the letters. The parse pipeline calls ``ocr_textless_pages`` first and runs Docling on the pages it
hands back (WORKER_API.md §2).

Runs locally (Transformers, lazy-loaded on the first scan) or on a vLLM server (``WORKER_VLM_OCR_URL``).
Granite answers in DocLang (XML). Its XML is sometimes broken (a mismatched tag): ``balance_tags`` then repairs it,
and only if that fails too the page keeps its plain text.
"""
from __future__ import annotations

import base64
import io
import json
import logging
import re
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from html import unescape
from pathlib import Path
from typing import Any

log = logging.getLogger("maktaba_worker.vlm_ocr")

PROMPT = "<doclang>"          # whole-page conversion (model card, "Prompts")
MAX_NEW_TOKENS = 16_384       # a dense vowelled page took 3,885 tokens
RENDER_SCALE = 2.0            # 144 dpi, as in the evaluation
MIN_TRANSFORMERS = (5, 23)     # first release with Granite Docling V2
MIN_TEXT_CHARS = 20           # fewer non-space characters on a page = no usable text layer

Pdf = Path | bytes


# --------------------------------------------------------------------------------- which pages


def _open(pdf: Pdf):
    import pypdfium2 as pdfium  # ships with docling

    return pdfium.PdfDocument(pdf if isinstance(pdf, bytes) else str(pdf))


def split_pages(pdf: Pdf, ocr: str = "auto", max_pages: int | None = None) -> tuple[list[int], list[int]]:
    """(1-based pages for Docling, pages for Granite). ``ocr``: auto = text-less pages only, force = all, off = none."""
    doc = _open(pdf)
    try:
        pages = list(range(1, min(len(doc), max_pages or len(doc)) + 1))
        if ocr == "force":
            return [], pages
        if ocr == "off":
            return pages, []
        textless = []
        for n in pages:
            text = doc[n - 1].get_textpage().get_text_range()
            if sum(not c.isspace() for c in text) < MIN_TEXT_CHARS:
                textless.append(n)
        return [n for n in pages if n not in textless], textless
    finally:
        doc.close()


def render_page(pdf: Pdf, page: int, scale: float = RENDER_SCALE):
    doc = _open(pdf)
    try:
        return doc[page - 1].render(scale=scale).to_pil().convert("RGB")
    finally:
        doc.close()


def merge_markdown(by_page: dict[int, str]) -> str:
    """Per-page Markdown in page order, with the contract's ``<!-- page: N -->`` separators."""
    return "\n\n".join(f"<!-- page: {n} -->\n\n{by_page[n].strip()}" for n in sorted(by_page))


# ------------------------------------------------------------------------------- DocLang output


def _deserialize(doclang: str) -> str:
    from docling_core.transforms.deserializer.doclang import DocLangDocDeserializer

    return DocLangDocDeserializer().deserialize_str(doclang, repair_unescaped_text=True).export_to_markdown()


_TOKEN = re.compile(r"<!\[CDATA\[.*?\]\]>|<!--.*?-->|<[^<>]*>", re.S)


def balance_tags(doclang: str) -> str:
    """Repair the usual model slip: a closing tag that skips open ones (``<text><rtl>…</text>``).

    Close the skipped tags first; drop a closing tag that closes nothing; close what is left at the end.
    Text and CDATA are never touched.
    """
    out: list[str] = []
    stack: list[str] = []
    pos = 0
    for m in _TOKEN.finditer(doclang):
        out.append(doclang[pos:m.start()])
        pos = m.end()
        tag = m.group(0)
        name = re.match(r"</?\s*([\w:.-]+)", tag)
        if tag.startswith(("<![CDATA[", "<!--", "<?")) or tag.endswith("/>") or not name:
            out.append(tag)
        elif tag.startswith("</"):
            if name.group(1) in stack:
                while stack:
                    top = stack.pop()
                    out.append(f"</{top}>")
                    if top == name.group(1):
                        break
        else:
            stack.append(name.group(1))
            out.append(tag)
    out.append(doclang[pos:])
    out.extend(f"</{t}>" for t in reversed(stack))
    return "".join(out)


def plain_text(doclang: str) -> str:
    """The text of DocLang without its tags, one paragraph per closed element."""
    s = doclang.replace("<![CDATA[", "").replace("]]>", "")      # CDATA first: its text has no '>'
    s = re.sub(r"</(?:text|heading|list_item|caption|cell|title|footnote|code|formula)>", "\n\n", s)
    s = unescape(re.sub(r"<[^>]+>", " ", s))
    return "\n\n".join(p for p in (re.sub(r"[ \t]+", " ", x).strip() for x in s.split("\n\n")) if p)


def doclang_to_markdown(doclang: str) -> tuple[str, str]:
    """DocLang -> (Markdown, how): ``ok``, ``repaired`` (broken XML fixed) or ``text`` (structure lost)."""
    try:
        return _deserialize(doclang), "ok"
    except Exception as exc:
        log.info("DocLang did not parse (%s); repairing", str(exc).splitlines()[0][:160])
    try:
        md = _deserialize(balance_tags(doclang))
        if md.strip():
            return md, "repaired"
    except Exception as exc:
        log.warning("DocLang repair failed (%s); keeping plain text", str(exc).splitlines()[0][:160])
    return plain_text(doclang), "text"


# ------------------------------------------------------------------------------------- engine


class GraniteOcr:
    """One page image -> DocLang. Local Transformers (one page at a time) or a vLLM server at ``url``."""

    def __init__(self, repo: str, *, device: str = "auto", url: str | None = None, served_model: str | None = None,
                 api_key: str | None = None, timeout_s: float = 900.0) -> None:
        self.repo, self.device, self.api_key, self.timeout_s = repo, device, api_key, timeout_s
        self.url = url.rstrip("/") if url else None
        self.served_model = served_model or repo
        self._lock = threading.Lock()
        self._model: Any = None
        self._processor: Any = None

    @property
    def backend(self) -> str:
        return "vllm" if self.url else "transformers"

    @property
    def loaded(self) -> bool:
        return bool(self.url) or self._model is not None

    def unavailable_reason(self) -> str | None:
        """Why this engine cannot run here, or None. Cheap: loads nothing."""
        if self.url:
            return None
        try:
            import torch
            import transformers
        except ImportError as exc:
            return f"{exc.name} is not installed"
        if self.device == "cpu" or not torch.cuda.is_available():
            return "needs a CUDA GPU or WORKER_VLM_OCR_URL"
        major, minor = (int(x) for x in transformers.__version__.split(".")[:2])
        if (major, minor) < MIN_TRANSFORMERS:
            return f"needs transformers>={'.'.join(map(str, MIN_TRANSFORMERS))} (found {transformers.__version__})"
        return None

    def _load(self) -> None:
        import torch
        from transformers import AutoModelForImageTextToText, AutoProcessor

        started = time.perf_counter()
        self._processor = AutoProcessor.from_pretrained(self.repo)
        device = "cuda" if self.device == "auto" else self.device
        self._model = AutoModelForImageTextToText.from_pretrained(self.repo, dtype=torch.bfloat16, device_map=device).eval()
        log.info("loaded %s in %.1fs", self.repo, time.perf_counter() - started)

    def doclang(self, image) -> str:
        if self.url:
            return self._remote(image)
        import torch

        with self._lock:
            if self._model is None:
                self._load()
            messages = [{"role": "user", "content": [{"type": "image", "image": image}, {"type": "text", "text": PROMPT}]}]
            inputs = self._processor.apply_chat_template(
                messages, add_generation_prompt=True, tokenize=True, return_dict=True, return_tensors="pt",
            ).to(self._model.device, dtype=torch.bfloat16)
            with torch.inference_mode():
                out = self._model.generate(**inputs, max_new_tokens=MAX_NEW_TOKENS, do_sample=False)
            # DocLang tags are special tokens: never skip them
            text = self._processor.decode(out[0, inputs["input_ids"].shape[1]:], skip_special_tokens=False)
            return text.removesuffix(self._processor.tokenizer.eos_token)

    def remote_request(self, image) -> dict[str, Any]:
        """Chat-completions body for vLLM (separate so it can be tested)."""
        buf = io.BytesIO()
        image.save(buf, format="PNG")
        url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        return {
            "model": self.served_model,
            "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}},
                                                      {"type": "text", "text": PROMPT}]}],
            "temperature": 0.0,
            "max_tokens": MAX_NEW_TOKENS,
            "skip_special_tokens": False,   # vLLM extra: keep the DocLang tags
        }

    def _remote(self, image) -> str:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(f"{self.url}/chat/completions", method="POST", headers=headers,
                                     data=json.dumps(self.remote_request(image)).encode())
        with urllib.request.urlopen(req, timeout=self.timeout_s) as res:  # noqa: S310 - operator-configured URL
            return json.loads(res.read())["choices"][0]["message"]["content"] or ""


_engine: GraniteOcr | None = None
_engine_lock = threading.Lock()


def engine(settings, models) -> GraniteOcr | None:
    """The process-wide engine, or None when ``WORKER_SCAN_OCR`` is not ``granite``."""
    global _engine
    if settings.scan_ocr != "granite":
        return None
    with _engine_lock:
        if _engine is None:
            _engine = GraniteOcr(models[settings.vlm_ocr_model].repo, device=settings.device,
                                 url=settings.vlm_ocr_url, served_model=settings.vlm_ocr_served_model,
                                 api_key=settings.vlm_ocr_api_key, timeout_s=settings.parse_timeout_s)
        return _engine


# --------------------------------------------------------------------------------- entry point


@dataclass
class ScanOcr:
    """What the parse pipeline gets back."""

    docling_pages: list[int]                                   # run Docling on these only
    markdown_by_page: dict[int, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)


def _pages(nums) -> str:
    return ",".join(map(str, nums))


def _read(eng: GraniteOcr, images: dict[int, Any], label: str) -> ScanOcr:
    started = time.perf_counter()
    out: dict[int, str] = {}
    how: dict[int, str] = {}
    for n, image in images.items():
        out[n], how[n] = doclang_to_markdown(eng.doclang(image))
    pages = sorted(images)
    warnings = [f"ocr_vlm: pages {_pages(pages)} ({label}; hamza and alif maqsura are normalised)"]
    repaired = [n for n in pages if how[n] == "repaired"]
    if repaired:
        warnings.append(f"ocr_repaired: pages {_pages(repaired)} (broken structure repaired)")
    malformed = [n for n in pages if how[n] == "text"]
    if malformed:
        warnings.append(f"ocr_malformed: pages {_pages(malformed)} (plain text kept, no structure)")
    empty = [n for n in pages if not out[n].strip()]
    if empty:
        warnings.append(f"ocr_low_confidence: pages {_pages(empty)} (no text read)")
    meta = {"ocr": True, "ocrEngine": label, "ocrPages": pages, "ocrSeconds": round(time.perf_counter() - started, 1)}
    return ScanOcr([], out, warnings, meta)


def ocr_textless_pages(pdf: Pdf, settings, models, ocr: str = "auto", max_pages: int | None = None) -> ScanOcr:
    """Granite reads the PDF's text-less pages; everything else goes back to Docling in ``docling_pages``.

    When Granite cannot run here (no GPU and no vLLM URL), every page goes back to Docling, whose own OCR
    (``WORKER_OCR_ENGINE``) then handles the scans, with an ``ocr_fallback`` warning.
    """
    docling_pages, scan_pages = split_pages(pdf, ocr, max_pages)
    eng = engine(settings, models) if scan_pages else None
    if eng is None:
        return ScanOcr(sorted(docling_pages + scan_pages))
    reason = eng.unavailable_reason()
    if reason:
        return ScanOcr(sorted(docling_pages + scan_pages),
                       warnings=[f"ocr_fallback: pages {_pages(scan_pages)} (granite unavailable: {reason})"])
    result = _read(eng, {n: render_page(pdf, n) for n in scan_pages}, f"{settings.vlm_ocr_model} ({eng.backend})")
    result.docling_pages = docling_pages
    return result


def ocr_image(image, settings, models) -> ScanOcr | None:
    """An image input is a one-page scan. None = Granite is off or cannot run: use Docling's OCR."""
    eng = engine(settings, models)
    if eng is None or eng.unavailable_reason():
        return None
    return _read(eng, {1: image.convert("RGB")}, f"{settings.vlm_ocr_model} ({eng.backend})")
