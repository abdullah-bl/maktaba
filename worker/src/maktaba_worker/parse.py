"""File bytes -> the contract's parse result (docs/WORKER_API.md §1-2).

- txt / md: read directly (no models).
- pdf: pages without a text layer go to Granite Docling V2 (vlm_ocr.py); the rest to Docling's standard
  pipeline with table structure. If Granite cannot run, Docling's own OCR reads the scans (warned).
- docx / pptx / xlsx / csv / html: Docling's format backends.
- image: Granite reads it as a one-page scan, else Docling's image pipeline with OCR.

Docling converters are not thread-safe: each parse thread keeps its own (``threading.local``); the parse
queue has exactly ``parse_concurrency`` threads.
"""
from __future__ import annotations

import io
import logging
import threading
import time
from dataclasses import dataclass, field
from pathlib import PurePath
from typing import Any, Callable

from . import vlm_ocr
from .chunking import Block, blocks_from_markdown, blocks_from_text, chunk_blocks
from .config import MODELS, Settings, detect_ocr_engines
from .errors import parse_failed, unsupported_type
from .text import language_of

log = logging.getLogger("maktaba_worker.parse")

KIND_BY_EXT = {
    "pdf": "pdf", "docx": "docx", "pptx": "pptx", "xlsx": "xlsx", "csv": "csv",
    "html": "html", "htm": "html", "xhtml": "html", "md": "md", "markdown": "md", "txt": "txt", "text": "txt",
    "png": "image", "jpg": "image", "jpeg": "image", "tif": "image", "tiff": "image", "webp": "image", "bmp": "image",
}
TITLE_MAX = 120


@dataclass
class ParseOptions:
    ocr: str = "auto"                # auto | force | off
    lang_hint: str | None = None


@dataclass
class Progress:
    """Shared with the job store: the parse thread writes, GET /v1/jobs reads."""

    stage: str = "queued"
    progress: float = 0.0
    on_change: Callable[[], None] | None = field(default=None, repr=False)

    def set(self, stage: str, progress: float) -> None:
        self.stage, self.progress = stage, round(max(0.0, min(1.0, progress)), 2)


def kind_of(filename: str, content_type: str = "") -> str:
    ext = PurePath(filename or "").suffix.lower().lstrip(".")
    if ext in KIND_BY_EXT:
        return KIND_BY_EXT[ext]
    ct = (content_type or "").lower()
    if "pdf" in ct:
        return "pdf"
    if "html" in ct:
        return "html"
    if ct.startswith("image/"):
        return "image"
    if "markdown" in ct:
        return "md"
    if ct.startswith("text/"):
        return "txt"
    raise unsupported_type(f"unsupported file type {ext or content_type or 'unknown'!r}")


def decode_text(data: bytes) -> str:
    """UTF-8 (with or without BOM), then UTF-16 with BOM, then Windows-1256 (old Arabic files)."""
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp1256", errors="replace")


# ------------------------------------------------------------------------------------- Docling

_local = threading.local()


def _ocr_options(settings: Settings):
    from docling.datamodel.pipeline_options import EasyOcrOptions, RapidOcrOptions

    engines = detect_ocr_engines()
    wanted = settings.ocr_engine
    if wanted in ("auto", "easyocr") and "easyocr" in engines:
        return EasyOcrOptions(lang=["ar", "en"]), "easyocr"
    if wanted in ("auto", "rapidocr") and "rapidocr" in engines:
        return RapidOcrOptions(), "rapidocr"       # no Arabic model: Latin text only
    return None, None


def converter(settings: Settings, ocr: bool):
    """This thread's Docling converter (with or without OCR on PDFs and images)."""
    cache = getattr(_local, "converters", None)
    if cache is None:
        cache = _local.converters = {}
    if ocr in cache:
        return cache[ocr]
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, ImageFormatOption, PdfFormatOption

    opts = PdfPipelineOptions()
    opts.do_table_structure = True
    opts.document_timeout = settings.parse_timeout_s
    ocr_opts, engine = _ocr_options(settings) if ocr else (None, None)
    opts.do_ocr = ocr_opts is not None
    if ocr_opts is not None:
        opts.ocr_options = ocr_opts
    conv = DocumentConverter(format_options={
        InputFormat.PDF: PdfFormatOption(pipeline_options=opts),
        InputFormat.IMAGE: ImageFormatOption(pipeline_options=opts),
    })
    cache[ocr] = (conv, engine)
    return cache[ocr]


def _docling_convert(data: bytes, filename: str, settings: Settings, ocr: bool, page_range: tuple[int, int] | None = None):
    from docling_core.types.io import DocumentStream

    conv, engine = converter(settings, ocr)
    kwargs: dict[str, Any] = {"raises_on_error": False, "max_num_pages": settings.max_pages}
    if page_range:
        kwargs["page_range"] = page_range
    result = conv.convert(DocumentStream(name=filename, stream=io.BytesIO(data)), **kwargs)
    if result.document is None or str(result.status).lower().endswith("failure"):
        errors = "; ".join(str(getattr(e, "error_message", e)) for e in (result.errors or []))[:300]
        raise parse_failed(f"docling could not read the file{': ' + errors if errors else ''}")
    return result, engine


_SKIP = {"page_header", "page_footer", "picture", "chart", "document_index", "marker", "empty_value"}


def blocks_from_docling(doc, skip_pages: set[int] = frozenset()) -> tuple[list[Block], list[dict]]:
    """Docling items in reading order -> blocks, plus figures (index, page, caption, width, height)."""
    blocks: list[Block] = []
    figures: list[dict] = []
    for item, _depth in doc.iterate_items():
        label = str(getattr(item, "label", "")).split(".")[-1].lower()
        prov = getattr(item, "prov", None) or []
        page = prov[0].page_no if prov else None
        if page in skip_pages:
            continue
        if label in ("picture", "chart"):
            caption = item.caption_text(doc) if hasattr(item, "caption_text") else ""
            bbox = prov[0].bbox if prov else None
            figures.append({"index": len(figures), "page": page, "caption": caption or None,
                            "width": round(bbox.width) if bbox else None, "height": round(bbox.height) if bbox else None})
            continue
        if label in _SKIP:
            continue
        if label == "table":
            md = item.export_to_markdown(doc=doc)
            caption = item.caption_text(doc) or None
            blocks.append(Block("table", md, page, caption=caption))
            continue
        text = getattr(item, "text", "") or ""
        if not text.strip():
            continue
        if label == "title":
            blocks.append(Block("heading", text, page, level=1))
        elif label == "section_header":
            blocks.append(Block("heading", text, page, level=min(6, 1 + int(getattr(item, "level", 1) or 1))))
        elif label == "list_item":
            marker = getattr(item, "marker", "") or "-"
            blocks.append(Block("list", f"{marker} {text}", page))
        elif label == "caption":
            blocks.append(Block("caption", text, page))
        else:
            blocks.append(Block("text", text, page))
    return blocks, figures


def markdown_by_page(doc, pages: list[int]) -> dict[int, str]:
    out: dict[int, str] = {}
    for n in pages:
        try:
            out[n] = doc.export_to_markdown(page_no=n)
        except Exception:  # noqa: BLE001 - a page Docling cannot export keeps no Markdown
            out[n] = ""
    return out


# ------------------------------------------------------------------------------------- results


def _title(blocks: list[Block], filename: str, kind: str = "") -> str | None:
    stem = PurePath(filename or "").stem.replace("-", " ").replace("_", " ").strip()
    if kind in ("xlsx", "csv") and stem:          # a sheet's first cell is not its title
        return stem
    for b in blocks:
        if b.kind == "heading" and b.level == 1:
            return " ".join(b.text.split())[:300]
    for b in blocks:
        for line in b.text.splitlines():
            line = line.strip(" #|-*")
            if line and len(line) < TITLE_MAX:
                return line
    return stem or None


def assemble(kind: str, blocks: list[Block], markdown: str, filename: str, page_count: int | None,
             figures: list[dict] | None = None, warnings: list[str] | None = None, meta: dict | None = None) -> dict:
    chunked = chunk_blocks(blocks)
    plain = "\n".join(b.text for b in blocks)
    language, ar_ratio = language_of(plain)
    return {
        "title": _title(blocks, filename, kind),
        "kind": kind,
        "language": language,
        "arRatio": ar_ratio,
        "pageCount": page_count,
        "wordCount": len(plain.split()),
        "markdown": markdown.strip(),
        "sections": chunked.sections,
        "chunks": chunked.chunks,
        "tables": chunked.tables,
        "figures": figures or [],
        "warnings": warnings or [],
        "meta": meta or {},
    }


def _contiguous(pages: list[int]) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for n in sorted(pages):
        if ranges and n == ranges[-1][1] + 1:
            ranges[-1] = (ranges[-1][0], n)
        else:
            ranges.append((n, n))
    return ranges


def parse_pdf(data: bytes, filename: str, settings: Settings, opts: ParseOptions, progress: Progress) -> dict:
    import pypdfium2 as pdfium

    try:
        pdf = pdfium.PdfDocument(data)
        page_count = len(pdf)
        pdf.close()
    except Exception as exc:  # noqa: BLE001
        raise parse_failed(f"not a readable PDF: {exc}") from None
    warnings: list[str] = []
    if page_count > settings.max_pages:
        warnings.append(f"truncated: pages after {settings.max_pages} were skipped")
    progress.set("ocr", 0.05)
    try:
        scan = vlm_ocr.ocr_textless_pages(data, settings, MODELS, opts.ocr, settings.max_pages)
    except Exception as exc:  # noqa: BLE001 - a Granite failure must not lose the document
        log.warning("granite OCR failed, falling back to docling: %s", exc)
        pages = list(range(1, min(page_count, settings.max_pages) + 1))
        scan = vlm_ocr.ScanOcr(pages, warnings=[f"ocr_fallback: granite failed ({type(exc).__name__})"])
    warnings += scan.warnings
    meta: dict[str, Any] = dict(scan.meta)
    granite_pages = set(scan.markdown_by_page)
    by_page: dict[int, str] = dict(scan.markdown_by_page)
    blocks_by_page: dict[int | None, list[Block]] = {n: blocks_from_markdown(md, n) for n, md in by_page.items()}
    figures: list[dict] = []
    docling_pages = scan.docling_pages
    if docling_pages:
        progress.set("layout", 0.3)
        # Docling's own OCR only when Granite is not reading the scans (or OCR is forced off for Granite).
        textless = set(vlm_ocr.split_pages(data, "auto", settings.max_pages)[1]) if opts.ocr != "off" else set()
        use_ocr = opts.ocr != "off" and bool((textless & set(docling_pages)) or opts.ocr == "force")
        ranges = _contiguous(docling_pages)
        page_range = (ranges[0][0], ranges[-1][1])
        try:
            result, engine = _docling_convert(data, filename, settings, use_ocr, page_range)
        except Exception as exc:  # noqa: BLE001 - an OCR engine crash must not lose the text layer
            if not use_ocr:
                raise
            log.warning("docling with OCR failed (%s), retrying without OCR", exc)
            warnings.append(f"ocr_failed: pages {','.join(map(str, sorted(textless)))} ({type(exc).__name__})")
            use_ocr = False
            result, engine = _docling_convert(data, filename, settings, False, page_range)
        doc = result.document
        skip = granite_pages | {n for n in range(page_range[0], page_range[1] + 1) if n not in docling_pages}
        blocks, figures = blocks_from_docling(doc, skip)
        for b in blocks:
            blocks_by_page.setdefault(b.page, []).append(b)
        by_page.update(markdown_by_page(doc, docling_pages))
        if use_ocr:
            meta.update(ocr=True, ocrEngine=engine)
            if engine is None:
                warnings.append(f"ocr_unavailable: pages {','.join(map(str, sorted(textless)))} (no OCR engine installed)")
            elif engine == "rapidocr":
                warnings.append(f"ocr_low_confidence: pages {','.join(map(str, sorted(textless)))} (rapidocr has no Arabic model)")
        for err in result.errors or []:
            warnings.append(f"docling: {str(getattr(err, 'error_message', err))[:200]}")
    progress.set("chunking", 0.9)
    blocks = [b for n in sorted(blocks_by_page, key=lambda x: (x is None, x or 0)) for b in blocks_by_page[n]]
    return assemble("pdf", blocks, vlm_ocr.merge_markdown(by_page), filename, page_count, figures, warnings, meta)


def parse_image(data: bytes, filename: str, settings: Settings, opts: ParseOptions, progress: Progress) -> dict:
    from PIL import Image

    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except Exception as exc:  # noqa: BLE001
        raise parse_failed(f"not a readable image: {exc}") from None
    progress.set("ocr", 0.1)
    scan = None if opts.ocr == "off" else vlm_ocr.ocr_image(image, settings, MODELS)
    if scan is not None:
        md = scan.markdown_by_page.get(1, "")
        return assemble("image", blocks_from_markdown(md, 1), vlm_ocr.merge_markdown({1: md}), filename, 1,
                        [], scan.warnings, scan.meta)
    result, engine = _docling_convert(data, filename, settings, opts.ocr != "off")
    blocks, figures = blocks_from_docling(result.document)
    warnings = [] if engine == "easyocr" else ["ocr_low_confidence: page 1 (no Arabic OCR engine available)"]
    return assemble("image", blocks, vlm_ocr.merge_markdown(markdown_by_page(result.document, [1])), filename, 1,
                    [], warnings, {"ocr": engine is not None, "ocrEngine": engine})


def parse_office(kind: str, data: bytes, filename: str, settings: Settings, progress: Progress) -> dict:
    progress.set("layout", 0.2)
    result, _ = _docling_convert(data, filename, settings, ocr=False)
    doc = result.document
    blocks, figures = blocks_from_docling(doc)
    pages = sorted({b.page for b in blocks if b.page is not None})
    if pages and kind in ("pptx", "xlsx"):
        markdown = vlm_ocr.merge_markdown(markdown_by_page(doc, pages))
        page_count = max(pages)
    else:
        markdown = doc.export_to_markdown()
        page_count = None
    return assemble(kind, blocks, markdown, filename, page_count, figures)


def parse(data: bytes, filename: str, content_type: str, settings: Settings, opts: ParseOptions,
          progress: Progress | None = None) -> dict:
    """Blocking: runs on a parse-queue thread."""
    progress = progress or Progress()
    started = time.perf_counter()
    kind = kind_of(filename, content_type)
    if not data:
        raise parse_failed("the file is empty")
    if kind == "txt":
        text = decode_text(data)
        result = assemble("txt", blocks_from_text(text), text, filename, None)
    elif kind == "md":
        text = decode_text(data)
        result = assemble("md", blocks_from_markdown(text), text, filename, None)
    elif kind == "pdf":
        result = parse_pdf(data, filename, settings, opts, progress)
    elif kind == "image":
        result = parse_image(data, filename, settings, opts, progress)
    else:
        result = parse_office(kind, data, filename, settings, progress)
    progress.set("done", 1.0)
    meta = result["meta"]
    meta.setdefault("ocr", False)
    meta["engine"] = "maktaba-worker" if kind in ("txt", "md") else f"docling {_docling_version()}"
    meta["elapsedMs"] = round((time.perf_counter() - started) * 1000)
    log.info("parsed %s: %s pages, %d chunks, %d ms", kind, result["pageCount"], len(result["chunks"]), meta["elapsedMs"])
    return result


def _docling_version() -> str:
    from importlib.metadata import PackageNotFoundError, version

    try:
        return version("docling")
    except PackageNotFoundError:
        return "unknown"
