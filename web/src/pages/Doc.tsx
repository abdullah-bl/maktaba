/* /doc/:id?chunk=…&q=… — reader, summary, links, file data (UI_SPEC §6.5). */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { date, isProcessing, kindLabel, LINK_KIND, num, STATUS_LABEL } from "../lib/format";
import { useAsync, useDocumentTitle, useMedia } from "../lib/hooks";
import { Link, navigate, useRoute, useScrollToId } from "../lib/router";
import { normalizeForMatch } from "../lib/text";
import type { DocDetail, ReaderPage } from "../lib/types";
import { Button, Confirm, Empty, ErrorNote, Icon, Notice, Placeholder, StatusChip, toast } from "../components/ui";
import { DocThumb } from "../components/DocCard";

type Tab = "read" | "summary" | "links" | "file";
type Chunk = ReaderPage["chunks"][number];

export function DocPage({ id }: { id: string }) {
  const { query } = useRoute();
  const chunk = query.get("chunk");
  const q = query.get("q") ?? "";
  const [tab, setTab] = useState<Tab>("read");
  const [confirm, setConfirm] = useState(false);
  const doc = useAsync(() => api.documents.get(id), [id], { pollMs: 1500, keepPolling: (d) => isProcessing(d.status) || d.enrichStatus === "running" || d.linkStatus === "running" });
  useDocumentTitle(doc.data?.title ?? "مستند");
  useEffect(() => { void api.documents.markOpened(id).catch(() => {}); }, [id]);
  useEffect(() => { if (chunk) setTab("read"); }, [chunk]);

  if (doc.error) return <div className="page"><ErrorNote error={doc.error} onRetry={doc.reload} /></div>;
  if (!doc.data) return <div className="page"><Placeholder lines={2} /><Placeholder lines={8} block /></div>;
  const d = doc.data;

  const remove = async () => {
    await api.documents.remove(d.id);
    toast("حُذف المستند.");
    navigate("/library");
  };

  return (
    <div className="page page-doc">
      <header className="doc-head">
        <Link to="/library" className="back-link"><Icon name="back" size={16} /> المكتبة</Link>
        <h1 dir="auto">{d.title}</h1>
        <p className="doc-meta">
          {kindLabel(d.kind)}
          {d.pageCount ? ` · ${num(d.pageCount)} ص` : ""}
          {d.wordCount ? ` · ${num(d.wordCount)} كلمة` : ""} · أضافه {d.ownerName} · {date(d.createdAt)}
          {d.collectionName && <> · <Link to={`/library?collection=${d.collectionId}`}>{d.collectionName}</Link></>}
        </p>
        <div className="doc-actions">
          {d.downloadUrl && <a className="btn btn-secondary btn-sm" href={d.downloadUrl} target="_blank" rel="noreferrer"><Icon name="external" size={16} /> فتح الأصل</a>}
          {d.downloadUrl && <a className="btn btn-quiet btn-sm" href={d.downloadUrl} download><Icon name="download" size={16} /> تنزيل</a>}
          <Button size="sm" variant="quiet" icon="chat" onClick={() => navigate(`/ask?doc=${d.id}`)}>اسأل عن هذا المستند</Button>
          <Button size="sm" variant="quiet" icon="search" onClick={() => navigate(`/search?doc=${d.id}&q=${encodeURIComponent(q || d.keywords[0] || d.title)}`)}>ابحث داخله</Button>
          <Button size="sm" variant="quiet" icon="refresh" onClick={() => void api.documents.reindex(d.id).then(() => { toast("بدأت إعادة الفهرسة."); doc.reload(); })}>إعادة الفهرسة</Button>
          <Button size="sm" variant="quiet" icon="trash" onClick={() => setConfirm(true)}>حذف</Button>
        </div>
        <Confirm open={confirm} onClose={() => setConfirm(false)} title="حذف المستند" body={`سيُحذف «${d.title}» من المكتبة ونتائج البحث والمحادثات الجديدة.`} action="احذف" onConfirm={() => void remove()} />
      </header>

      {d.status !== "ready" && <PipelineNotice doc={d} onRetry={() => void api.documents.retry(d.id).then(doc.reload)} />}

      <div className="tabs" role="tablist" aria-label="أقسام المستند">
        {([["read", "قراءة"], ["summary", "الملخص"], ["links", `الوصلات${d.links.length ? ` (${num(d.links.length)})` : ""}`], ["file", "بيانات الملف"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab${tab === k ? " is-active" : ""}`} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>

      <div role="tabpanel">
        {tab === "read" && <Reader doc={d} chunkId={chunk} q={q} />}
        {tab === "summary" && <SummaryTab doc={d} />}
        {tab === "links" && <LinksTab doc={d} />}
        {tab === "file" && <FileTab doc={d} />}
      </div>
    </div>
  );
}

function PipelineNotice({ doc, onRetry }: { doc: DocDetail; onRetry: () => void }) {
  if (doc.status === "error")
    return (
      <div className="notice notice-error" role="alert">
        <Icon name="alert" />
        <span>{doc.error ?? "تعذّر تحليل الملف. جرّب صيغة أخرى أو أعد المحاولة."}</span>
        <Button size="sm" variant="quiet" icon="refresh" onClick={onRetry}>إعادة المحاولة</Button>
      </div>
    );
  const stages = ["queued", "parsing", "chunking", "embedding", "ready"] as const;
  const at = stages.indexOf(doc.status as (typeof stages)[number]);
  return (
    <div className="pipeline" role="status" aria-live="polite">
      <strong>جارٍ المعالجة…</strong>
      <ol>
        {stages.slice(0, 4).map((s, i) => (
          <li key={s} className={i < at ? "is-done" : i === at ? "is-now" : ""}>{STATUS_LABEL[s]}</li>
        ))}
      </ol>
    </div>
  );
}

/* ----------------------------------------------------------------- reader */

function Reader({ doc, chunkId, q }: { doc: DocDetail; chunkId: string | null; q: string }) {
  const wide = useMedia("(min-width: 1100px)");
  const [chunks, setChunks] = useState<Chunk[]>([]);
  const [next, setNext] = useState<number | null>(0);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const targetOrdinal = chunkId ? Number(chunkId.split(":").pop()) : null;

  const load = async (offset: number, limit = 40) => {
    setLoading(true);
    try {
      const page = await api.documents.read({ id: doc.id, offset, limit });
      setChunks((c) => (offset === 0 ? page.chunks : [...c, ...page.chunks]));
      setNext(page.nextOffset);
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    setChunks([]);
    // load far enough to include the target chunk
    void load(0, Math.max(40, (Number.isFinite(targetOrdinal) && targetOrdinal !== null ? targetOrdinal : 0) + 10));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, doc.status]);
  useScrollToId(targetOrdinal !== null ? `c-${targetOrdinal}` : null, chunks.length > 0);

  const terms = useMemo(() => q.split(/\s+/).map(normalizeForMatch).filter((t) => t.length >= 2), [q]);

  if (doc.status !== "ready" && !chunks.length) return <Placeholder lines={6} block />;
  if (error) return <ErrorNote error={error} onRetry={() => void load(0)} />;
  if (!loading && !chunks.length)
    return <Empty title={doc.warnings[0] ?? "لا يحتوي هذا المستند نصًا قابلًا للقراءة."}>{doc.kind === "image" && <DocThumb doc={doc} />}</Empty>;

  const headings = chunks.filter((c) => c.kind === "heading");
  return (
    <div className="reader-layout">
      {wide && headings.length > 1 && (
        <nav className="outline" aria-label="أقسام المستند">
          <p className="outline-title">الأقسام</p>
          <ol>
            {headings.map((h) => (
              <li key={h.ordinal}><a href={`#c-${h.ordinal}`} onClick={(e) => { e.preventDefault(); document.getElementById(`c-${h.ordinal}`)?.scrollIntoView({ block: "start", behavior: "smooth" }); }}>{h.text}</a></li>
            ))}
          </ol>
        </nav>
      )}
      <article className="reading">
        {chunks.map((c) => (
          <Fragment key={c.ordinal}>
            {c.page !== null && chunks.find((x) => x.page === c.page) === c && c.ordinal > 0 && <div className="page-mark" aria-hidden="true">ص {num(c.page)}</div>}
            <ChunkView chunk={c} terms={terms} target={c.ordinal === targetOrdinal} />
          </Fragment>
        ))}
        {next !== null && (
          <div className="reading-more">
            <Button busy={loading} onClick={() => void load(next)}>تابع القراءة</Button>
          </div>
        )}
      </article>
    </div>
  );
}

function ChunkView({ chunk, terms, target }: { chunk: Chunk; terms: string[]; target: boolean }) {
  const id = `c-${chunk.ordinal}`;
  const cls = `chunk${target ? " is-target" : ""}`;
  if (chunk.kind === "heading") return <h2 id={id} tabIndex={-1} className={`${cls} chunk-heading`} dir="auto">{chunk.text}</h2>;
  if (chunk.kind === "table") return <TableChunk id={id} cls={cls} text={chunk.text} />;
  return (
    <div id={id} tabIndex={-1} className={cls} dir="auto">
      {chunk.text.split(/\n{2,}/).map((p, i) => (
        <p key={i}>{terms.length ? markTerms(p, terms) : p}</p>
      ))}
    </div>
  );
}

/** Pipe-table markdown → a real table; anything else stays as preformatted text. */
function TableChunk({ id, cls, text }: { id: string; cls: string; text: string }) {
  const rows = text.split("\n").filter((l) => l.trim().startsWith("|") && !/^\|\s*-/.test(l.trim()));
  if (rows.length < 2) return <pre id={id} tabIndex={-1} className={`${cls} chunk-pre`} dir="auto">{text}</pre>;
  const cells = rows.map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  return (
    <div id={id} tabIndex={-1} className={`${cls} table-wrap`}>
      <table>
        <thead><tr>{cells[0]!.map((c, i) => <th key={i} dir="auto">{c}</th>)}</tr></thead>
        <tbody>{cells.slice(1).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} dir="auto">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function markTerms(text: string, terms: string[]) {
  const out: ReactNode[] = [];
  const re = /[\p{L}\p{N}\p{M}]+/gu;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const n = normalizeForMatch(m[0]);
    if (terms.some((t) => n === t || (n.length > t.length && n.endsWith(t) && n.length - t.length <= 3))) {
      out.push(text.slice(at, m.index), <mark key={m.index}>{m[0]}</mark>);
      at = m.index + m[0].length;
    }
  }
  out.push(text.slice(at));
  return out;
}

/* ------------------------------------------------------------ other tabs */

function SummaryTab({ doc }: { doc: DocDetail }) {
  if (doc.enrichStatus === "running" || doc.enrichStatus === "pending") return <Notice>جارٍ التلخيص… يظهر الملخص هنا عند اكتماله.</Notice>;
  return (
    <div className="summary-tab reading-col">
      {doc.summary ? <p className="lede" dir="auto">{doc.summary}</p> : <Empty title="لا يوجد ملخص لهذا المستند." />}
      {doc.keyPoints.length > 0 && (<><h2>أهم النقاط</h2><ul className="points">{doc.keyPoints.map((p, i) => <li key={i} dir="auto">{p}</li>)}</ul></>)}
      {doc.keywords.length > 0 && (
        <>
          <h2>كلمات مفتاحية</h2>
          <div className="chip-row">{doc.keywords.map((k) => <Link key={k} to={`/search?q=${encodeURIComponent(k)}`} className="chip">{k}</Link>)}</div>
        </>
      )}
      {doc.questions.length > 0 && (
        <>
          <h2>أسئلة يجيب عنها المستند</h2>
          <ul className="questions">{doc.questions.map((q) => <li key={q}><Link to={`/ask?doc=${doc.id}&q=${encodeURIComponent(q)}`} dir="auto">{q}</Link></li>)}</ul>
        </>
      )}
      {doc.authors.length > 0 && (<><h2>المؤلفون</h2><p>{doc.authors.join("، ")}</p></>)}
    </div>
  );
}

function LinksTab({ doc }: { doc: DocDetail }) {
  if (doc.linkStatus === "running" || doc.linkStatus === "pending") return <Notice>جارٍ ربط المستندات… تظهر الوصلات هنا عند اكتمالها.</Notice>;
  if (!doc.links.length) return <Empty title="لا وصلات لهذا المستند بعد." action={<Link to="/graph" className="link-btn">افتح خريطة الروابط</Link>} />;
  return (
    <div className="links-tab">
      <ul className="link-list">
        {doc.links.map((l) => (
          <li key={l.docId + l.kind} className="link-row">
            <span className={`link-kind kind-${l.kind}`}>{LINK_KIND[l.kind] ?? l.kind}</span>
            <div className="link-main">
              <Link to={`/doc/${l.docId}`} dir="auto">{l.title}</Link>
              {l.why && <p className="muted small" dir="auto">{l.why}</p>}
            </div>
            <span className="score-bar" title={`${Math.round(l.score * 100)}٪`}><span style={{ inlineSize: `${l.score * 100}%` }} /></span>
          </li>
        ))}
      </ul>
      <Link to={`/graph?center=${doc.id}`} className="btn btn-secondary btn-md"><Icon name="graph" /> عرض في الخريطة</Link>
    </div>
  );
}

function FileTab({ doc }: { doc: DocDetail }) {
  const rows: [string, ReactNode][] = [
    ["اسم الملف", doc.filename ? <bdi>{doc.filename}</bdi> : "—"],
    ["النوع", kindLabel(doc.kind)],
    ["اللغة", doc.language === "ar" ? "العربية" : doc.language === "en" ? "الإنجليزية" : doc.language === "mixed" ? "مختلطة" : "—"],
    ["الصفحات", num(doc.pageCount)],
    ["الكلمات", num(doc.wordCount)],
    ["المقاطع", num(doc.chunkCount)],
    ["الحالة", <StatusOrReady key="s" doc={doc} />],
    ["أضيف", date(doc.createdAt)],
    ["فُهرس", doc.indexedAt ? date(doc.indexedAt) : "—"],
    ["المصدر", doc.url ? <a href={doc.url} target="_blank" rel="noreferrer" dir="ltr">{doc.url}</a> : doc.sourceKind === "folder" ? "مجلد مراقَب" : "رفع يدوي"],
  ];
  if (doc.folderPath) rows.push(["المسار", <bdi key="p" dir="ltr">{doc.folderPath}</bdi>]);
  return (
    <div className="file-tab">
      <dl className="kv">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>
      {doc.warnings.length > 0 && (
        <div className="warnings">
          <h2>ملاحظات التحليل</h2>
          <ul>{doc.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}
    </div>
  );
}

const StatusOrReady = ({ doc }: { doc: DocDetail }) => (doc.status === "ready" ? <span>جاهز</span> : <StatusChip status={doc.status} error={doc.error} />);
