# Agent layer: Ask, reports, graph logic

All LLM work runs inside onebase actions through one shared client `onebase/lib/llm.ts`
(OpenAI-compatible chat completions, streaming, tool calling, per-provider timeouts, retries).

## 1. LLM client

- Providers and models come from `LLM_PROVIDERS` / `LLM_DEFAULT_MODEL` in env (ARCHITECTURE §15).
- `chat({model, messages, tools?, json?: boolean, signal?, timeoutMs?, onDelta?})`.
- Timeouts: first call to a model 240 s (cold load), later calls 60 s for tool rounds, 300 s for final
  answers and report sections. One retry on network errors, none on timeouts.
- `json:true` asks for a JSON object; parse defensively (strip code fences, find the outermost braces);
  on a parse failure retry once with the "return only JSON" reminder, then fail with a clear error.
- Arabic text is never "fixed" or transliterated by code. It is passed through exactly.

## 2. Ask (conversations / messages)

`agent.ask({conversationId, question, model?})` creates the user message and the assistant message
(`status:"running"`), enqueues the work, and returns `{messageId}` immediately. The UI subscribes to
`messages.get({id})`.

Agent loop (max 6 tool rounds, 14 tool calls, 6 minutes total):

1. System prompt (Arabic; write it well, keep it in `lib/prompts.ts`): you are the librarian of this
   library. Answer from the library only. Search before answering. Read what you cite. Cite as `[R#]`.
   If the library does not contain the answer, say so plainly and name the closest documents. Answer in the
   user's language (default Arabic). Be direct; structure with short headings or lists only when useful.
2. Tools for the model (camelCase args): `search_library`, `read_document`, `list_documents`,
   `get_document`, `get_document_links`. They call the same handlers as the UI functions and MCP tools.
   Call `search_library` first unless the question names a specific document.
3. Ref registry: every retrieved chunk gets the next free `[R#]` for the message. Steps are recorded in
   Arabic: "بحثت عن: ‹query› — 8 نتائج", "فتحت: ‹title› (القسم ٣)".
4. Final answer streams into `message.partial` (patches every ~300 ms, not per token), then `content` is
   set, `status:"done"`, `latencyMs`. `citations[]` holds the refs that the answer actually uses
   (refs mentioned in the text; unused ones are dropped).
5. Cancel: `messages.cancel` sets a flag; the loop checks it between steps and stops with `status:"cancelled"`.
6. Validation: every `[R#]` in the final text must exist in the message's registry. Unknown refs are
   removed from the text.

A follow-up question sees the previous turns of the conversation (last 6 messages) for pronoun and
topic continuity, but must search again for new facts.

No evidence at all (every search empty): answer that the library has nothing on it, do not fill the gap
from general knowledge.

## 3. Links and graph

Link kinds: `semantic`, `cite`, `entity`, `manual`.

- **semantic** — `ingest.link` after enrichment. Take up to 12 of the document's chunks that are closest
  to the document's centroid; run `search.run` (dense only, rerank on) for each; aggregate chunk
  similarities per other document (mean of its best 3 chunk pairs); keep the top 8 documents above the
  threshold `links.minSemantic` (default 0.55 on the rerank score). `why`: the best matching section pair.
- **cite** — in the document's reference section (last section titled المراجع / المصادر / References /
  Bibliography, or bracketed-number lines in the last 10% of chunks), extract titles (quoted strings,
  or `title=` fields) and URLs; match them to other documents by normalised-title containment
  (≥ 12 characters, token overlap ≥ 0.6) or exact URL. Direction: citing → cited.
- **entity** — two documents sharing ≥ 2 entities, or one strong entity (person / org / work with weight
  ≥ 0.6) when both have few entities. Computed on demand in `graph.get` from `docEntities`
  (not stored in `links`). `why`: the shared entity names.
- **manual** — the user links two documents, optional note.

`graph.get({centerId?, collectionId?, depth, kinds, limit})` returns nodes (documents) and edges.
For a centre document at depth 2: its direct links plus one hop further, with edges among the included
nodes. Node `degree` = number of included edges. More than `limit` nodes (default 150): keep the highest
degree nodes and set `truncated:true`.

Manual links never age out. Recompute semantic links for a document when it is re-processed.

## 4. Reports

`reports.create({topic, collectionId?, docIds?, title?, model?})` creates the report row and enqueues
`reports.generate`. `stage` is an Arabic label the UI shows live: "تخطيط التقرير", "بحث في المكتبة",
"قراءة معمّقة", "كتابة", "تجهيز المصادر". `stageDetail` says what is happening now.

1. **Plan** — one LLM call returns `{title, outline: [{heading, searchQueries: string[]}], aspect}` from
   the topic and the scope (collection digests if available).
2. **Search** — 2–4 queries per section through `search.run` (rerank on); plus one library-wide pass.
   Deduplicate chunks; cap at 60 sources.
3. **Read** — for the top ~25 sources fetch the neighbouring chunks so the model sees full context.
4. **Write** — one LLM call per outline section (streamed into `stageDetail`), in Arabic, every factual
   sentence cited `[R#]`.
5. **Finalize** — executive summary (≤ 120 words), then a "ثغرات وأسئلة مقترحة" section listing what the
   library could not answer. Assemble Markdown:

```
# {title}
> النطاق: {label} · {date}

## الخلاصة التنفيذية
## {section 1} …
## المصادر
1. [R1] {doc title} — ص {page} · {collection}
## ثغرات وأسئلة مقترحة
```

6. `related` = the documents most cited by the report. `status:"ready"`, `wordCount`.

A report with an empty library or a topic with no hits ends `error` with an Arabic explanation
("لا توجد في المكتبة مواد كافية حول هذا الموضوع"), never a fabricated text.

Exports: `GET /api/reports/:id/export.{md|html|docx}` (md and html are P0, docx is P1).
HTML export is a standalone styled Arabic document.

## 5. Library digests (P1)

- `collections.digest({id})`: ≤ 150 words on what the collection covers + 5 suggested questions.
  Stored on the collection. Refreshed when its documents change materially or on request.
- Library overview: `library.overview()` shows counts, most-linked and most-recent documents, and top
  entities per type. No LLM call in the overview query itself.
