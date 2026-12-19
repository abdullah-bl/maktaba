# UI Spec — مكتبة (Maktaba)

> **v2 (2026-12-20):** the information architecture in §6 is replaced by `docs/CONTRACT.md` §5 (data lake, no sign-in). Design direction, RTL rules, copy voice and states (§3–§5, §7–§8) still apply.

Audience: the frontend builder. Read with `docs/CONTRACT.md` (every function and shape you consume) and
`ARCHITECTURE.md` §0, §16, §17. The taste skill is applied as described in §8.

---

## 1. What this product is, in one paragraph

A quiet reading product. People put documents into a shared library, then search, ask, read and get
reports out of it. The screen is mostly **text**: Arabic document text, Arabic answers, Arabic snippets.
So the design is typographic first — paper, ink, one accent — and everything else (chrome, borders,
colour, motion) stays out of the way. The bar: a well-set Arabic book crossed with a precise tool
(Linear / Notion / Reflect grade of restraint), RTL-native, never a dashboard of cards.

Default language **Arabic**, direction **RTL**. English appears only inside document content, model names
and technical identifiers. Numbers use Western digits.

---

## 2. Stack and boundaries

- React 19 + Vite + TypeScript in `web/`. No UI kit (no MUI, no shadcn, no Tailwind unless you prefer its
  utilities — hand-written CSS with design tokens is the default). Small libraries allowed: a router,
  `d3-force` (graph), `marked` or `markdown-it` (render report/message markdown), `dompurify`.
- Fonts self-hosted via `@fontsource/*` packages (no Google Fonts requests at runtime).
- Builds into `../public/` and is served by onebase at `/`. The data layer is **only** `web/src/lib/api.ts`:
  a typed object with one method per function in CONTRACT §3, plus subscriptions. Screens never import
  onebase directly. That file is the single place that changes when the mock is replaced by the real backend.
- Onebase client: `import { OnebaseClient, anyApi as api } from "/_onebase/client.js"` — read
  `~/code/onebase/docs/getting-started.md` and `docs/client.md` first and confirm how queries are
  subscribed to and how mutations/actions are called (**VERIFY**).

During the foundation wave the app runs against **`.mock/`** — a throwaway onebase project on
`http://127.0.0.1:8797` that you write: the same module names and function names as CONTRACT §3, returning
rich Arabic fixture data (no real models). It uses the same password auth pattern the real backend will
use (`~/code/onebase/examples/notes-auth`). Vite dev server on `5173` proxies `/_onebase/*` to `8797`.
The mock must simulate: ingest progress (a new document walks queued → parsing → … → ready over ~8 s),
a running Ask answer (message appears `running`, `partial` grows, then `done` with refs and steps), and a
report walking its stages.

---

## 3. Design direction (brand brief)

**Idea: paper and ink with one green.** A library, not an app shell.

- Ground: warm paper (off-white with a warm tint, not `#fff`); raised surface: slightly lighter paper.
- Ink: near-black warm grey. Muted ink for metadata only, never for body text.
- Lines instead of shadows: 1 px hairlines group things; elevation is rare.
- One accent: deep green (link, primary button, focus, selected state, "ready" status). No second brand
  colour. No violet, lavender, purple or blue-purple anywhere. No decorative gradients, glass blur,
  glows, neumorphism, tilt or 3D.
- Functional colours, used only for meaning: marker-yellow (search highlights — like a real highlighter
  pen on paper), amber (processing / warning), red (error / destructive).
- Radius: soft and consistent (one scale). Buttons, inputs and cards share the family.
- Type (self-hosted):
  - UI: **IBM Plex Sans Arabic** (400 / 500 / 600 / 700) — it carries Latin and digits too.
  - Reading (document text, report body, answers): **Amiri** at 19–20 px / 1.9 — a real Naskh for long
    Arabic reading. This contrast (Sans UI, Naskh content) is the product's signature.
  - Code / identifiers: IBM Plex Mono, with `dir="ltr"` and `unicode-bidi: isolate`.
- Scale: 12 · 13 · 14 · 16 · 20 · 24 · 32 (· 44 for the home search only). Body UI text 15–16 px.
- Line lengths: reading column 62–72 Arabic characters (~ 680–760 px); results column ≤ 880 px.
- Motion: quiet and meaningful only. Linked cards lift 2 px on hover, underlines draw, buttons step on
  hover and press on click, focus rings are always visible. Streaming text simply appears. No scroll
  reveals, no fade-in on every section, no parallax, no skeletons that shimmer forever. Respect
  `prefers-reduced-motion`.

---

## 4. Arabic and RTL rules (binding)

1. `<html lang="ar" dir="rtl">`. Layout with CSS logical properties (`margin-inline-start`, `inset-inline-end`,
   `border-inline-start`…). No `left`/`right` in layout CSS.
2. User content and snippets get `unicode-bidi: plaintext` so mixed Arabic/Latin/numbers order themselves.
   Latin identifiers, file names and code sit in `<bdi>` / `dir="auto"` elements.
3. Mirror only directional icons (back/forward arrows, "open" chevrons). Do not mirror clocks, documents,
   search, magnifiers.
4. Shortcuts are physical keys (Ctrl/Cmd+K) and shown LTR.
5. Arabic text is never "fixed": what the backend sends is rendered as is. Do not strip tashkeel, do not
   re-order, do not auto-correct. Never apply `text-transform` to Arabic.
6. Use `font-variant-numeric: tabular-nums` for tables and counters. Use ` hanging-punctuation`-free
   settings; set `text-wrap: pretty` on headings and `balance` on short titles.
7. Line-height for Arabic ≥ 1.7 for body, ≥ 1.5 for UI labels; never letter-spacing on Arabic.

---

## 5. Copy voice

The app speaks in plain, warm, modern Standard Arabic (فصحى ميسّرة، سياق سعودي). Short sentences. Verbs first.

- Buttons and actions: **imperative verb + object** — "أضف مستندًا"، "ابدأ التقرير"، "تصدير Markdown"،
  "إعادة المحاولة"، "إلغاء"، "حفظ الإعدادات". One primary action per screen region.
- Titles name the thing: "المكتبة"، "نتائج البحث"، "محادثات"، "التقارير"، "خريطة الروابط"، "الساريخ"، "الإعدادات".
- Empty state = one sentence that states the situation + one action. Example (library):
  "المكتبة فارغة. أضف أول مستند أو اربط مجلدًا يراقبه التطبيق."
- Error = what happened + the next step. Example: "تعذّر تحليل الملف. جرّب صيغة أخرى أو أعد المحاولة."
- Statuses: "في الانتظار"، "جارٍ التحليل"، "جارٍ التقسيم"، "جارٍ التضمين"، "جاهز"، "تعذّر".
  Enrichment: "جارٍ التلخيص"، link: "جارٍ ربط المستندات". Prefer one visible label — "جارٍ المعالجة…" —
  with the precise stage in a tooltip/secondary line.
- Kinds: "PDF"، "Word"، "PowerPoint"، "Excel"، "صفحة ويب"، "نص"، "صورة".
- Link kinds: "تشابه" (semantic)، "اقتباس" (cite)، "شخصية أو جهة" (entity)، "يدوي" (manual).
- **Never**: "الخاص بك / الخاصة بك" (say "مكتبتك"، "محادثاتك")، "من فضلك"، "كنقطة انطلاق"، "لا تتردد"،
  "سلس/بشكل سلس"، "قوي/ robust"، "يُرجى"، exclamation marks, emoji in UI copy, transliterations
  ("الجيميني"، "الدوكلينج") — use the Latin name for products: "Docling"، "EmbeddingGemma".

---

## 6. Information architecture

Shell: right sidebar (240 px; collapsible to 64 px icons-with-tooltips; off-canvas drawer under 768 px).
Brand mark "مكتبة" set in Amiri bold at top. Nav, in order:

| Nav | Route | One idea |
|---|---|---|
| الرئيسية | `/` | the entrance: one big search field |
| المكتبة | `/library` | everything in the library, as cards |
| محادثات | `/ask`, `/ask/:id` | ask the library, with history |
| التقارير | `/reports`, `/reports/:id` | research reports |
| خريطة الروابط | `/graph` | how documents are linked |
| الساريخ | `/history` | everything you did, resumable |

Sidebar foot: worker status dot (healthy / degraded) with tooltip, settings icon (`/settings`), user menu
(name, sign out).

Global: `Ctrl/Cmd+K` opens the **search palette** from anywhere — a centred dialog with a large input,
suggestions while typing (`search.suggest`), recent searches when empty, ↑↓ to move, Enter → `/search?q=…`.
Every screen has one obvious way back to search.

### 6.1 Welcome and sign-in — `/welcome`
Shown when signed out. This is the one screen built as a **taste-skill page** (kind `software`): a hero
with a short plain statement of what the product is and one hard fact, the **real app UI as a live
`app-frame`** (a composed search-results fragment with real Arabic text from the fixtures — never a
screenshot), and the sign-in / create-first-account card (one form; "إنشاء الحساب الأول" only while no
owner exists). No marketing sections beyond the hero and one "how it works" strip (ثلاث خطوات: أضف · ابحث · اسأل).

### 6.2 Home — `/`
Centred column (max 760 px): the search field (44 px type, paper card, search icon at start, `⌘K` hint at
end), below it: recent searches as quiet chips (≤ 6, each re-runs the search), then two sections —
"أضيف حديثًا" (last 6 documents as compact cards) and "المجموعات" (chips/tiles with counts).
When the library is empty: the onboarding empty state — a drop zone ("اسحب الملفات هنا") with three
quiet actions: رفع ملف · رابط · ملاحظة، and "ربط مجلد مراقَب" → settings.

### 6.3 Search results — `/search?q=…&collection=…&doc=…`
Top: the query field (editable, re-runs on Enter), filters row (collection select, kind chips, toggle
"إعادة الترتيب الدقيق"), and a meta line in Arabic: "3 نتائج في مستندين · 420 ملّي · 3 نماذج". Result groups
per document: a document header (title, kind, pages, link count, open) then its hits — each hit is a
snippet in the reading face with **marker highlights**, page + section path in muted text, `[R#]` ref badge.
Click → `/doc/:id?chunk=:chunkId&q=:query` (reader scrolled to the chunk, highlights kept).
Side panel (≥ 1100 px): "اسأل عن هذه النتائج" (pre-fills an Ask conversation scoped to the results),
best-document list, and a quiet models line ("bge-m3 · embeddinggemma · qwen3 — تم") with a visible notice
when `degraded` is non-empty ("البحث الدلالي غير متاح الآن — النتائج نصية فقط").
States: loading (structured placeholders), no results (suggest: fewer words / remove filters / ask instead),
worker down (notice + still show lexical results).

### 6.4 Library — `/library`
Toolbar: inline filter input, status chips (الكل / جاهز / قيد المعالجة / تعذّر), collection chips, sort
(الأحدث · الاسم · عدد الوصلات), and the add menu (**أضف**: ملف · رابط · ملاحظة). Whole page is a drop target
(overlay "أفلت لإضافة الملفات"). Cards in a responsive grid (≥ 4 / 3 / 2 / 1 columns): card image (page-1
thumbnail or a type tile set in Amiri with the extension), title (2 lines), meta line (kind · pages · date),
two-line summary, status chip only when not ready, duplicate marker, link count. Hover: lift 2 px.
Upload progress list (bottom corner) with per-file stage and error + "إعادة المحاولة".

### 6.5 Document — `/doc/:id?chunk=…&q=…`
Header: title, meta line, owner, actions (فتح الأصل · تنزيل · إعادة الفهرسة · حذف). Tabs:
- **قراءة** — sections outline in a side rail (sticky, ≥ 1100 px); body in Amiri, chunks rendered seamlessly
  with headings, tables and figures inline; query highlights when arriving from search; "اسأل عن هذا
  المستند" action.
- **الملخص** — summary paragraph, "أهم النقاط" list, "كلمات مفتاحية" chips, "أسئلة يجيب عنها المستند",
  entities chips, authors.
- **الوصلات** — list of linked documents (kind badge, why, score bar), each opens the doc or the graph
  centred on it ("عرض في الخريطة").
- **بيانات الملف** — file name, type, size, language, pages, words, chunks, models indexed, warnings,
  dates, folder path/state.

### 6.6 Ask — `/ask`, `/ask/:id`
Left (RTL: start) rail: conversations list (title, relative time, new conversation button). Main: thread.
User messages as quiet paper cards; assistant answer in Amiri 18 px with `[R#]` citation pills — hover/focus
shows the source snippet in a popover, click opens the source document at that chunk. Above the answer a
collapsible steps line: "بحث · 3 استعلامات · قرأ 4 مستندات" expanding to a step list. While running:
a small status ("أبحث في المكتبة…" → "أقرأ المستندات…" → "أكتب الإجابة…") and the partial text; a stop
button. No evidence → the answer says so plainly (backend copy) and offers "ابحث بكلمات أقل".
Composer: multi-line input (Enter sends, Shift+Enter newline), scope selector (كل المكتبة / مجموعة /
مستندات مختارة), model selector (grouped by provider; shows "محلي"), send button. Empty state:
4 suggested questions derived from the library.
History column shows the last 30 conversations, searchable.

### 6.7 Reports — `/reports`, `/reports/:id`
List: title, topic line, date, status, word count, "فتح". Detail: title + topic, **stage tracker**
(خطوط العناوين → كل قسم) with the current section name and a progress bar, then the report rendered from
Markdown in Amiri (TOC in a side rail, sticky), "المصادر" list (all `[R#]` refs), "مستندات ذات صلة",
export actions (Markdown · HTML), cancel while running, regenerate.

### 6.8 Graph — `/graph`
Full-bleed canvas, paper ground. Nodes = documents (size by degree, colour by collection tint or status;
title labels in Plex Sans 12 px, always readable, hide labels under a zoom threshold), edges by kind
(تشابه solid green with width by score · اقتباس dashed ink · شخصية أو جهة dotted amber · يدوي solid ink).
Controls: search-to-centre, kind filters, collection filter, depth (1/2), legend, "إعادة الرسم".
Select a node → side panel: title, summary, meta, top links, actions (فتح المستند · اسأل عنه · توسيع من
هنا). An edge hover shows "why". Empty state: "لا توجد روابط بعد — تُحسب بعد فهرسة كل مستند."

### 6.9 History — `/history`
One list grouped by day (اليوم · أمس · هذا الأسبوع · أقدم), items: kind icon, title, subtitle, time, and
the whole row is a resume action (search re-runs in `/search`, conversation/report/document opens).
Filter chips by kind. "مسح الساريخ" with confirmation.

### 6.10 Settings — `/settings` (owner sees all; members see a subset)
Sections as a left-rail tabbed layout: **النماذج** (embedding model toggles with dimension and Arabic-fit
note, reranker toggle, worker status card, LLM providers + default model, "اختبار الاتصال")،
**المجلد المراقَب** (paths, enable, recursive, "فحص الآن", last scan, added count) ، **المجموعات**
(create/rename/delete, doc counts) ، **الوصول** (owner: open/close sign-up, members list, **MCP**:
endpoint URL `http://<host>:8791/mcp`, how to add an API key, tool list) ، **الحساب** (name, sign out).

---

## 7. States every screen must design

Loading (structure-preserving placeholders) · empty (copy + action from §5) · error (Arabic message + retry)
· partial/degraded (worker or LLM down: say so in one notice, keep the rest working) · long content
(very long titles, 300-char file names, unbroken Latin strings, 40-hit results) · mixed RTL/LTR ·
processing (pipeline stages on cards) · running (Ask / report) · destructive confirmation (delete, clear).
Widths: 1440, 1024, 768, 390 — no horizontal overflow at any of them, and nothing important hidden.

Accessibility: visible focus everywhere; 44 px targets on touch; every control named; `aria-live` for
streaming answers and progress; contrast ≥ 4.5:1 for text; dialogs trap focus and close on Escape.

---

## 8. Applying the taste skill (`design-taste-frontend`)

1. Load it first: `skill_view(name='design-taste-frontend')`. If its content comes back pruned, read
   `~/.agents/skills/design-taste-frontend/SKILL.md` and the references it names (read
   `system.md`, `layout-v4.md`, `copy.md`, `copy-voice.md` before designing).
2. The skill's subject is websites; this is an app. Apply it in two ways and say so in your report:
   - **Welcome page (§6.1) is built by the skill's full run**: kind `software`, dealt hero
     (`assets/layout/deal.mjs`), palette from our brand through `scripts/start.mjs brand`, the motion
     layer's hover/press/focus, the checker scripts and `gate.mjs`. Its copy-lint rules are written for
     English — Arabic copy cannot be linted by it; lint the Latin strings only and waive the rest with the
     reason "Arabic copy — not covered by copy-lint" in `.taste-skill/waivers.json`. The kit is built LTR:
     check whether `system.css` uses logical properties and adapt for RTL in your own page CSS without
     editing the skill's files.
   - **The whole app follows the skill's rules**: one system (one button pair, one card family, one
     radius scale, one link look, nesting two boxes deep at most), equal content edges, every visual
     renders at every width, no scroll-linked motion, quiet hover micro-interactions, the keyboard and
     a11y checklist, "never" list (no violet, no tilt, no scroll reveals, no invented claims), and
     `perf.mjs` budgets. Run `consistency.mjs`, `assets/layout/check.mjs` and `gate.mjs` against the built
     app's welcome page and main screens (`--start http://127.0.0.1:5173/`); for findings that only apply
     to marketing pages, waive each with its reason — never hide a check.
3. Do not copy the skill's kit into `web/` wholesale. Take its tokens (through `start.mjs brand`), its
   motion conventions and its rules; write React components in the app's own CSS.

---

## 9. Foundation-wave deliverables and checks

- `web/` builds (`bun run build` → `../public/`), dev server runs on 5173 against `.mock/` on 8797.
- All screens in §6 implemented against the mock, all states in §7 reachable in the mock.
- Verified in a real browser (Playwright is installed; use `~/.sandbox/venvs/gpu-ml`'s playwright or a bun
  playwright install): sign in, search, open a document, ask a question and watch it stream, open a
  report, open the graph, resume from history, change a setting.
- Screenshots at 1440, 768 and 390 for: welcome, home, search results, library, document (reading),
  ask, report, graph, history, settings — saved to `docs/screenshots/` and looked at, not just taken.
- No console errors, no network requests outside 127.0.0.1, no placeholder copy ("لوريم", "TODO", "نص تجريبي").
- Report: what is done, what the gate/checker said (the `GATE:` line first, waivers, open FAILs), the
  final palette and type scale in a few lines, and anything in the contract you had to assume.
