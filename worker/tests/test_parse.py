"""Parse pipeline without models: Granite is stubbed, Docling only runs when installed."""
import importlib.util
from pathlib import Path

import pytest

from maktaba_worker import parse as parse_mod
from maktaba_worker import vlm_ocr
from maktaba_worker.config import load_settings
from maktaba_worker.parse import ParseOptions, kind_of, parse

SAMPLES = Path(__file__).resolve().parents[2] / "samples"
has_docling = importlib.util.find_spec("docling") is not None


def test_kind_of():
    assert kind_of("a.PDF") == "pdf" and kind_of("x", "image/png") == "image" and kind_of("n.markdown") == "md"
    with pytest.raises(Exception):
        kind_of("a.exe", "application/octet-stream")


def _two_page_pdf() -> bytes:
    pdfium = pytest.importorskip("pypdfium2")
    doc = pdfium.PdfDocument.new()
    doc.new_page(595, 842)
    doc.new_page(595, 842)
    import io
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_scanned_pages_come_from_granite(monkeypatch):
    data = _two_page_pdf()                       # two pages without a text layer

    def fake_ocr(pdf, settings, models, ocr="auto", max_pages=None):
        md = {1: "# المقامة الإسكندرية\n\nحكى الحارث بن همام قال.", 2: "| أ | ب |\n|---|---|\n| 1 | 2 |"}
        return vlm_ocr.ScanOcr([], md, ["ocr_vlm: pages 1,2 (test)"], {"ocr": True, "ocrEngine": "granite (test)"})

    monkeypatch.setattr(vlm_ocr, "ocr_textless_pages", fake_ocr)
    r = parse(data, "scan.pdf", "application/pdf", load_settings(), ParseOptions())
    assert r["pageCount"] == 2 and r["title"] == "المقامة الإسكندرية"
    assert r["markdown"].startswith("<!-- page: 1 -->") and "<!-- page: 2 -->" in r["markdown"]
    assert [c["page"] for c in r["chunks"]] == [1, 2] and r["tables"][0]["page"] == 2
    assert r["warnings"] == ["ocr_vlm: pages 1,2 (test)"] and r["meta"]["ocrEngine"] == "granite (test)"


def test_granite_crash_falls_back(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("cuda out of memory")

    monkeypatch.setattr(vlm_ocr, "ocr_textless_pages", boom)
    monkeypatch.setattr(parse_mod, "_docling_convert", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("no docling")))
    with pytest.raises(RuntimeError, match="no docling"):           # it reached Docling instead of failing on Granite
        parse(_two_page_pdf(), "scan.pdf", "", load_settings(), ParseOptions())


@pytest.mark.skipif(not has_docling or not SAMPLES.exists(), reason="docling or samples missing")
@pytest.mark.parametrize("name,kind,min_chunks", [
    ("عبد-العزيز-آل-سعود.docx", "docx", 5),
    ("دليل-مكتبة-السريع.html", "html", 3),
    ("سكان-المناطق-السعودية-2022.xlsx", "xlsx", 1),
])
def test_office_samples(name, kind, min_chunks):
    r = parse((SAMPLES / name).read_bytes(), name, "", load_settings(), ParseOptions())
    assert r["kind"] == kind and len(r["chunks"]) >= min_chunks and r["language"] in ("ar", "mixed")
    assert all(len(c["text"]) <= 1200 for c in r["chunks"])
