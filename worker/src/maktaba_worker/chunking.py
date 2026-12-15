"""Blocks -> sections + chunks (docs/WORKER_API.md §1 "Parse result" rules).

The parser turns every input (Docling items, Granite Markdown, plain Markdown/text) into a flat list of
``Block``s in reading order; this module is the only place that decides chunk boundaries:

- target 450–900 characters, hard max 1,200; split on paragraphs, then sentences, then words;
- a heading starts a new chunk and is carried into the first chunk under it (and into ``sectionPath``);
- a table is one chunk when it fits, otherwise split by rows with the header repeated.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

TARGET_MIN = 450
TARGET_MAX = 900
HARD_MAX = 1200
PATH_SEP = " › "

_SENTENCE_END = re.compile(r"(?<=[.!?؟؛…])\s+|\n+")


@dataclass
class Block:
    kind: str                       # heading | text | list | table | caption
    text: str                       # plain text (for a table: its Markdown)
    page: int | None = None
    level: int = 1                  # headings only
    caption: str | None = None      # tables only


@dataclass
class Chunked:
    sections: list[dict] = field(default_factory=list)
    chunks: list[dict] = field(default_factory=list)
    tables: list[dict] = field(default_factory=list)


def estimate_tokens(text: str) -> int:
    # Arabic subword tokenisers average ~3.5 characters per token, English ~4.
    return max(1, round(len(text) / 3.7))


def split_long(text: str, limit: int = HARD_MAX) -> list[str]:
    """Split one paragraph into pieces of at most ``limit`` characters: sentences first, then words."""
    text = text.strip()
    if len(text) <= limit:
        return [text] if text else []
    pieces: list[str] = []
    buf = ""
    for sentence in (s.strip() for s in _SENTENCE_END.split(text)):
        if not sentence:
            continue
        if len(sentence) > limit:                       # no sentence break: cut on words
            if buf:
                pieces.append(buf)
                buf = ""
            words, cur = sentence.split(), ""
            for w in words:
                if cur and len(cur) + 1 + len(w) > limit:
                    pieces.append(cur)
                    cur = w
                else:
                    cur = f"{cur} {w}" if cur else w
                while len(cur) > limit:                 # one enormous "word" (a URL, base64...)
                    pieces.append(cur[:limit])
                    cur = cur[limit:]
            buf = cur
            continue
        if buf and len(buf) + 1 + len(sentence) > TARGET_MAX:
            pieces.append(buf)
            buf = sentence
        else:
            buf = f"{buf} {sentence}" if buf else sentence
    if buf:
        pieces.append(buf)
    return pieces


def split_table(markdown: str, limit: int = HARD_MAX) -> list[str]:
    """A Markdown table as one piece, or row groups that each repeat the header and separator rows."""
    markdown = markdown.strip()
    if len(markdown) <= limit:
        return [markdown]
    lines = markdown.splitlines()
    head = lines[:2] if len(lines) > 1 and set(lines[1].replace("|", "").strip()) <= set("-: ") else lines[:1]
    rows = lines[len(head):]
    header = "\n".join(head)
    pieces, cur = [], []
    for row in rows:
        if cur and len(header) + sum(len(r) + 1 for r in cur) + len(row) + 1 > limit:
            pieces.append("\n".join([header, *cur]))
            cur = []
        cur.append(row if len(header) + len(row) + 1 <= limit else row[: max(1, limit - len(header) - 1)])
    if cur:
        pieces.append("\n".join([header, *cur]))
    return pieces


def chunk_blocks(blocks: list[Block]) -> Chunked:
    out = Chunked()
    stack: list[tuple[int, str, int]] = []          # open headings: (level, title, section index)
    pending_heading: list[str] = []                 # headings not yet attached to a chunk
    buf: list[str] = []
    buf_kinds: set[str] = set()
    buf_page: int | None = None
    last_page: int | None = None

    def path() -> str | None:
        return PATH_SEP.join(t for _, t, _ in stack) or None

    def emit(text: str, kind: str, page: int | None) -> int:
        ordinal = len(out.chunks)
        out.chunks.append({"ordinal": ordinal, "text": text, "page": page, "sectionPath": path(),
                           "kind": kind, "tokens": estimate_tokens(text)})
        return ordinal

    def flush() -> None:
        nonlocal buf, buf_kinds, buf_page
        if not buf:
            return
        text = "\n\n".join(buf)
        kind = "list" if buf_kinds == {"list"} else "caption" if buf_kinds == {"caption"} else "text"
        if pending_heading:
            text = "\n".join(pending_heading) + "\n\n" + text
            pending_heading.clear()
        emit(text, kind, buf_page)
        buf, buf_kinds, buf_page = [], set(), None

    def flush_headings() -> None:
        """Headings with nothing under them still become (heading) chunks, so they stay searchable."""
        if pending_heading:
            emit("\n".join(pending_heading), "heading", last_page)
            pending_heading.clear()

    for b in blocks:
        text = b.text.strip()
        if not text:
            continue
        if b.kind == "heading":                         # close the sections this heading ends first
            flush()
            while stack and stack[-1][0] >= max(1, min(int(b.level or 1), 6)):
                stack.pop()
        if b.page is not None:
            last_page = b.page
            for _, _, idx in stack:                     # every open section reaches this page
                sec = out.sections[idx]
                sec["pageTo"] = b.page if sec["pageTo"] is None else max(sec["pageTo"], b.page)
        if b.kind == "heading":
            flush()
            title = " ".join(text.split())[:300]
            level = max(1, min(int(b.level or 1), 6))
            while stack and stack[-1][0] >= level:
                stack.pop()
            if pending_heading and len("\n".join(pending_heading)) > TARGET_MIN:
                flush_headings()
            stack.append((level, title, len(out.sections)))
            out.sections.append({"ordinal": len(out.sections), "level": level, "title": title,
                                 "pageFrom": b.page, "pageTo": b.page})
            pending_heading.append(title)
            continue
        if b.kind == "table":
            flush()
            first = None
            for piece in split_table(text):
                if pending_heading:
                    piece = "\n".join(pending_heading) + "\n\n" + piece
                    pending_heading.clear()
                ordinal = emit(piece, "table", b.page)
                first = ordinal if first is None else first
            out.tables.append({"index": len(out.tables), "page": b.page, "caption": b.caption,
                               "markdown": text, "chunkOrdinal": first})
            continue
        for piece in split_long(text):
            size = sum(len(x) + 2 for x in buf)
            if buf and (size + len(piece) > TARGET_MAX) and (size >= TARGET_MIN or size + len(piece) > HARD_MAX):
                flush()
            if not buf:
                buf_page = b.page
            buf.append(piece)
            buf_kinds.add(b.kind)
            if sum(len(x) + 2 for x in buf) >= TARGET_MAX:
                flush()
    flush()
    flush_headings()
    return out


# ------------------------------------------------------------------------ Markdown / plain text

_HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_LIST = re.compile(r"^\s*(?:[-*+•]|\d+[.)]|[٠-٩]+[.)])\s+")
_PAGE = re.compile(r"^<!--\s*page:\s*(\d+)\s*-->$")
_IMAGE_ONLY = re.compile(r"^(?:!\[[^\]]*\]\([^)]*\)|<!--\s*image\s*-->)$")


def blocks_from_markdown(markdown: str, page: int | None = None) -> list[Block]:
    """Markdown (ours, Granite's or a user's .md) -> blocks. ``<!-- page: N -->`` comments set the page."""
    blocks: list[Block] = []
    para: list[str] = []
    table: list[str] = []
    para_kind = "text"
    in_code = False

    def end_para() -> None:
        nonlocal para, para_kind
        if para:
            blocks.append(Block(para_kind, "\n".join(para) if para_kind == "list" else " ".join(para), page))
        para, para_kind = [], "text"

    def end_table() -> None:
        nonlocal table
        if table:
            blocks.append(Block("table", "\n".join(table), page))
        table = []

    for raw in markdown.splitlines():
        line = raw.rstrip()
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            para.append(stripped)
            continue
        m = _PAGE.match(stripped)
        if m:
            end_para()
            end_table()
            page = int(m.group(1))
            continue
        if stripped.startswith("|"):
            end_para()
            table.append(stripped)
            continue
        end_table()
        if not stripped or _IMAGE_ONLY.match(stripped) or stripped.startswith("<!--"):
            end_para()
            continue
        m = _HEADING.match(stripped)
        if m:
            end_para()
            blocks.append(Block("heading", m.group(2), page, level=len(m.group(1))))
            continue
        if _LIST.match(stripped):
            if para_kind != "list":
                end_para()
            para_kind = "list"
            para.append(stripped)
            continue
        if para_kind == "list":
            end_para()
        para.append(stripped)
    end_para()
    end_table()
    return blocks


def blocks_from_text(text: str) -> list[Block]:
    """Plain text: blank lines separate paragraphs; single newlines are kept as spaces."""
    paras = re.split(r"\n\s*\n", text.replace("\r\n", "\n"))
    return [Block("text", " ".join(p.split())) for p in paras if p.strip()]
