# Granite Docling V2 2B vs Docling standard pipeline, on the Arabic samples

Run 2026-12-15 on the GB10 (CUDA, torch 2.11). Granite: `ibm-granite/granite-docling-v2-2b`, Transformers 5.23.0,
bf16, greedy, prompt `<doclang>`, one page at a time (no vLLM, no batching). Docling: 2.159.0 standard pipeline,
`do_ocr=True` (auto engine → RapidOCR), TableFormer on. Pages rendered at 144 dpi for Granite.

## Method

Ground truth is the HTML each sample PDF was rendered from (`samples/_build/raw/*.page.html`). Extracted words are
aligned to it with difflib; score = matched words ÷ max(extracted, ground-truth span). **Exact** compares spelling as
is; **normalised** first applies the search normaliser (drop diacritics/tatweel, أإآٱ→ا, ى→ي, ة→ه, ؤ→و, ئ→ي).
The scanned page is page 2 of the Kalila wa Dimna PDF, rotated and noised; it is scored by characters against
Docling's extraction of the clean digital page.

## Text

| Page | Docling exact | Granite exact | Docling normalised | Granite normalised |
|---|---:|---:|---:|---:|
| Aramco p1 (bilingual prose) | 94.2 | 78.0 | 94.2 | **96.7** |
| Aramco p7 | **97.1** | 81.9 | **97.1** | 96.2 |
| Renewable energy p5 | **97.9** | 86.1 | **97.9** | 96.9 |
| Riyadh bilingual p1 | **98.2** | 84.9 | **98.2** | 96.5 |
| Quantum mechanics p2 (formulas) | **99.2** | 73.7 | **99.2** | 96.7 |
| Ibn Khaldun p1 (classical prose) | **100** | 58.8 | **100** | 89.8 |
| Antara p1 (vowelled poetry) | **100** | 13.8 | **100** | 75.2 |
| **Scanned page**, characters, letters only | 0.1 | **92.6** | — | — |
| Scanned page, characters, with diacritics | 0.0 | **80.4** | — | — |

## Table (built from `سكان-المناطق-السعودية-2022.xlsx`: 2-row header with a merged cell, a 3-column total row)

Both recover the structure, the merged header and all 30 numbers. Docling reverses word order in multi-word
Arabic cells ("المكرمة مكة", "الشمالية الحدود", "السكان عدد )2022("). Granite keeps word order but drops hamza
("الاجمالي") and places the total label in one cell instead of spanning three.

## Findings

1. **Granite never emits أ إ آ ى.** 0 occurrences on every page (the source pages have dozens); the tokenizer
   round-trips them fine, so this is learned behaviour. It writes ا and ي instead: على → علي, إلى → الي.
   Search is unaffected (the normaliser folds the same letters); displayed text, quotes, citations and reports are.
   It also misreads some dotted letters on clean pages (العربية → العريبة) and much more on the scan.
2. **On digital PDFs Docling's text layer is better** — exact and near-instant (0.1 s/page after warm-up).
   Its weakness is bidi: English runs inside Arabic come out reversed or with misplaced brackets (")Saudi Aramco",
   "ocmarA", "%100"), and multi-word Arabic table cells come out word-reversed.
3. **On scans Granite is the only option that works.** RapidOCR (Docling's auto pick here) returned 2 characters.
4. The ligature corruption seen earlier ("يف", "رشكة") comes from pdftotext/PyMuPDF only; Docling's own PDF parser
   reads these files correctly. The mock data builder uses PyMuPDF, the real worker uses Docling.
5. One DocLang output (scanned page) had a malformed tag and failed to deserialize — needs a fallback that keeps
   the raw text.
6. Speed here: ~40 tokens/s, 11–40 s per page (93 s for the dense scan), 5.2 GB GPU memory, Transformers without
   batching. The card's 7–10 pages/s is vLLM on an H100 with many pages in flight; not measured here.

## Recommendation

Keep the standard pipeline for digital PDFs and Office files. Route to Granite Docling V2 only pages with no
usable text layer (scans, images) — where it turns "no text" into ~93% correct letters — and fix bidi order of
Latin runs and table cells in Docling's output separately. Mark Granite-sourced pages (spelling is normalised) so
the reader and citations can say so. Not tested: the 500M model, vLLM throughput on the GB10, handwriting.

Scripts and raw outputs were in the session scratchpad (`gdtest/`), not kept in the repo.
