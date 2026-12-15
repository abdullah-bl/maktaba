from maktaba_worker.chunking import (
    HARD_MAX, TARGET_MAX, Block, blocks_from_markdown, blocks_from_text, chunk_blocks, split_long, split_table,
)

PARA = "هذه جملة عربية قصيرة تتحدث عن المكتبة والبحث في المستندات. "


def test_long_paragraph_splits_on_sentences_under_hard_max():
    text = PARA * 60
    pieces = split_long(text)
    assert len(pieces) > 1
    assert all(len(p) <= HARD_MAX for p in pieces)
    assert all(p.endswith(".") for p in pieces[:-1])          # never mid-sentence here


def test_text_without_sentence_breaks_is_cut_on_words():
    pieces = split_long("كلمة " * 600)
    assert all(len(p) <= HARD_MAX for p in pieces)
    assert all(not p.startswith(" ") for p in pieces)


def test_heading_attached_and_section_path():
    blocks = [Block("heading", "الباب الأول", 1, 1), Block("heading", "المقدمة", 1, 2),
              Block("text", PARA * 3, 1), Block("heading", "الباب الثاني", 3, 1), Block("text", PARA, 4)]
    out = chunk_blocks(blocks)
    assert [s["title"] for s in out.sections] == ["الباب الأول", "المقدمة", "الباب الثاني"]
    assert out.chunks[0]["text"].startswith("الباب الأول\nالمقدمة")
    assert out.chunks[0]["sectionPath"] == "الباب الأول › المقدمة"
    assert out.chunks[-1]["sectionPath"] == "الباب الثاني"
    assert out.sections[0]["pageTo"] == 1 and out.sections[2]["pageFrom"] == 3 and out.sections[2]["pageTo"] == 4


def test_chunks_respect_target_sizes():
    out = chunk_blocks([Block("text", PARA * 2, 1) for _ in range(30)])
    sizes = [len(c["text"]) for c in out.chunks]
    assert all(s <= HARD_MAX for s in sizes)
    assert all(s >= 400 for s in sizes[:-1])
    assert [c["ordinal"] for c in out.chunks] == list(range(len(out.chunks)))


def test_large_table_split_by_rows_with_header():
    rows = "\n".join(f"| المنطقة {i} | {i * 1000} |" for i in range(200))
    md = "| المنطقة | السكان |\n|---|---|\n" + rows
    pieces = split_table(md)
    assert len(pieces) > 1 and all(p.startswith("| المنطقة | السكان |\n|---|---|") for p in pieces)
    out = chunk_blocks([Block("table", md, 2, caption="جدول ١")])
    assert out.tables == [{"index": 0, "page": 2, "caption": "جدول ١", "markdown": md, "chunkOrdinal": 0}]
    assert {c["kind"] for c in out.chunks} == {"table"}


def test_markdown_blocks_pages_headings_lists_tables():
    md = "<!-- page: 1 -->\n\n# العنوان\n\nفقرة أولى\nتكملة\n\n- بند\n- بند ثان\n\n<!-- page: 2 -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"
    kinds = [(b.kind, b.page) for b in blocks_from_markdown(md)]
    assert kinds == [("heading", 1), ("text", 1), ("list", 1), ("table", 2)]
    assert blocks_from_markdown(md)[1].text == "فقرة أولى تكملة"


def test_plain_text_paragraphs():
    assert [b.text for b in blocks_from_text("سطر\nثان\n\n\nفقرة")] == ["سطر ثان", "فقرة"]


def test_orphan_heading_becomes_heading_chunk():
    out = chunk_blocks([Block("text", PARA, 1), Block("heading", "خاتمة", 2, 1)])
    assert out.chunks[-1]["kind"] == "heading" and out.chunks[-1]["text"] == "خاتمة"
    assert len(out.chunks[0]["text"]) < TARGET_MAX
