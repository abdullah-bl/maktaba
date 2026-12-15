"""Granite page OCR (vlm_ocr.py): routing, DocLang fallback, request shape. The model run is opt-in."""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from maktaba_worker import vlm_ocr
from maktaba_worker.config import MODELS, OCR_MODELS, Settings

SAMPLES = Path(__file__).resolve().parents[2] / "samples"
SCANNED = SAMPLES / "صفحة-ممسوحة-ضوئيا.pdf"
DIGITAL = SAMPLES / "أرامكو-السعودية.pdf"


def test_registry_has_granite():
    spec = OCR_MODELS["granite-docling-v2-2b"]
    assert spec.repo == "ibm-granite/granite-docling-v2-2b"
    assert spec.kind == "ocr"


def test_scanned_page_goes_to_granite_digital_pages_do_not():
    assert vlm_ocr.split_pages(SCANNED) == ([], [1])
    docling, granite = vlm_ocr.split_pages(DIGITAL)
    assert granite == [] and docling[0] == 1


def test_ocr_option_force_and_off():
    _, forced = vlm_ocr.split_pages(DIGITAL, "force")
    assert forced and forced[0] == 1
    assert vlm_ocr.split_pages(SCANNED, "off") == ([1], [])


def test_skipped_closing_tag_is_repaired_with_structure():
    # the real slip from the scanned sample: </rtl> missing before </text>
    bad = ("<doclang><text><rtl><![CDATA[الفقرة الأولى]]></text>"
           "<text><rtl><![CDATA[الفقرة الثانية]]></rtl></text></doclang>")
    assert vlm_ocr.balance_tags(bad) == bad.replace("</text><text>", "</rtl></text><text>", 1)
    md, how = vlm_ocr.doclang_to_markdown(bad)
    assert how == "repaired"
    assert [p.strip() for p in md.split("\n\n") if p.strip()] == ["الفقرة الأولى", "الفقرة الثانية"]


def test_stray_closing_tag_is_dropped_and_open_tags_closed():
    assert vlm_ocr.balance_tags("<a>x</b></a><c>y") == "<a>x</a><c>y</c>"
    assert vlm_ocr.balance_tags("<a><![CDATA[</b>]]><br/></a>") == "<a><![CDATA[</b>]]><br/></a>"


def test_plain_text_fallback():
    assert vlm_ocr.plain_text("<text><![CDATA[قال دمنة]]></text><text>إن &amp; الملك</text>") == "قال دمنة\n\nإن & الملك"


def test_merge_markdown_orders_pages():
    assert vlm_ocr.merge_markdown({2: "ب", 1: "أ"}) == "<!-- page: 1 -->\n\nأ\n\n<!-- page: 2 -->\n\nب"


def test_vllm_request_keeps_special_tokens():
    from PIL import Image

    eng = vlm_ocr.GraniteOcr("ibm-granite/granite-docling-v2-2b", url="http://127.0.0.1:8000/v1/")
    body = eng.remote_request(Image.new("RGB", (8, 8), "white"))
    assert eng.url == "http://127.0.0.1:8000/v1" and eng.backend == "vllm"
    assert eng.unavailable_reason() is None
    assert body["skip_special_tokens"] is False and body["temperature"] == 0.0
    assert body["messages"][0]["content"][0]["image_url"]["url"].startswith("data:image/png;base64,")


def test_scan_ocr_off_hands_everything_to_docling():
    s = Settings()
    s.scan_ocr = "off"
    res = vlm_ocr.ocr_textless_pages(SCANNED, s, MODELS)
    assert res.docling_pages == [1] and res.markdown_by_page == {}


@pytest.mark.gpu
@pytest.mark.skipif(os.environ.get("WORKER_GPU_TESTS") != "1", reason="set WORKER_GPU_TESTS=1 (loads a 2B model)")
def test_granite_reads_the_scanned_arabic_page():
    s = Settings()
    s.scan_ocr = "granite"
    res = vlm_ocr.ocr_textless_pages(SCANNED, s, MODELS)
    assert res.docling_pages == []
    from maktaba_worker.text import normalize

    text = normalize(res.markdown_by_page[1])   # the page is fully vowelled; compare as search does
    # page 2 of Kalila wa Dimna, scanned
    assert normalize("الملك") in text and normalize("الحاضرين") in text
    assert res.warnings[0].startswith("ocr_vlm: pages 1")
    assert "ocr_malformed" not in " ".join(res.warnings)   # broken DocLang is repaired, not flattened
    assert res.meta["ocrPages"] == [1]
