/* /reports and /reports/:id — sourced long-form reports (UI_SPEC §6.7). */
import { useMemo, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from "react";
import { api } from "../lib/api";
import { ago, errorText, num, sourcesCount, wordsCount } from "../lib/format";
import { useAsync, useDocumentTitle, useMedia } from "../lib/hooks";
import { headingsOf, renderMarkdown, withHeadingIds } from "../lib/markdown";
import { Link, navigate } from "../lib/router";
import type { Report } from "../lib/types";
import { Button, Confirm, Empty, ErrorNote, Icon, Placeholder, toast } from "../components/ui";

const STATUS: Record<Report["status"], string> = { queued: "في الانتظار", running: "قيد الكتابة", ready: "جاهز", error: "تعذّر", cancelled: "أُوقف" };
const busy = (r: Report) => r.status === "queued" || r.status === "running";

export function ReportsPage() {
  useDocumentTitle("التقارير");
  const list = useAsync(() => api.reports.list(), [], { pollMs: 2000, keepPolling: (d) => d.items.some(busy) });
  const cols = useAsync(() => api.collections.list(), []);
  const [topic, setTopic] = useState("");
  const [col, setCol] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!topic.trim()) return;
    setSending(true);
    setError(null);
    try {
      const { id } = await api.reports.create({ topic: topic.trim(), collectionId: col || null });
      navigate(`/reports/${id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="page page-reports">
      <header className="page-head"><h1>التقارير</h1></header>
      <form className="report-form panel" onSubmit={submit}>
        <label className="field">
          <span>موضوع التقرير</span>
          <textarea rows={2} value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="مثال: تطور قطاع الطاقة المتجددة في السعودية" dir="auto" />
        </label>
        <div className="report-form-bar">
          <select aria-label="المصادر" value={col} onChange={(e) => setCol(e.target.value)}>
            <option value="">من كل المكتبة</option>
            {cols.data?.items.map((c) => <option key={c.id} value={c.id}>من مجموعة: {c.name}</option>)}
          </select>
          <Button type="submit" variant="primary" icon="report" busy={sending} disabled={!topic.trim()}>اكتب التقرير</Button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
      </form>

      {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : list.loading && !list.data ? <Placeholder lines={5} /> : !list.data?.items.length ? (
        <Empty title="لم تكتب تقريرًا بعد.">اكتب موضوعًا أعلاه، ويُبنى التقرير من مستندات المكتبة مع الإشارة إلى كل مصدر.</Empty>
      ) : (
        <ul className="report-list">
          {list.data.items.map((r) => (
            <li key={r.id}>
              <Link to={`/reports/${r.id}`} className="report-row">
                <strong dir="auto">{r.title}</strong>
                <span className={`status${r.status === "error" ? " status-error" : busy(r) ? " status-busy" : ""}`}>{busy(r) && <span className="pulse-dot" aria-hidden="true" />}{STATUS[r.status]}</span>
                <span className="muted small">{r.wordCount ? `${wordsCount(r.wordCount)} · ` : ""}{sourcesCount(r.sources.length)} · {ago(r.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const STAGES = [["plan", "جمع المصادر والخطة"], ["write", "كتابة الأقسام"], ["done", "اكتمل"]] as const;

export function ReportPage({ id }: { id: string }) {
  const wide = useMedia("(min-width: 1100px)");
  const r = useAsync(() => api.reports.get(id), [id], { pollMs: 1200, keepPolling: busy });
  const [confirm, setConfirm] = useState(false);
  useDocumentTitle(r.data?.title ?? "تقرير");
  const html = useMemo(() => withHeadingIds(renderMarkdown((r.data?.contentMd ?? "").replace(/^# .*\n/, ""))), [r.data?.contentMd]);
  const toc = useMemo(() => headingsOf(r.data?.contentMd ?? ""), [r.data?.contentMd]);
  const refs = useMemo(() => new Map((r.data?.sources ?? []).map((s) => [s.ref, s])), [r.data?.sources]);

  if (r.error) return <div className="page"><ErrorNote error={r.error} onRetry={r.reload} /></div>;
  if (!r.data) return <div className="page"><Placeholder lines={8} block /></div>;
  const rep = r.data;
  const stageAt = rep.status === "ready" ? 2 : rep.stage === "write" ? 1 : 0;

  const onCite = (e: ReactMouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]");
    const s = el && refs.get(el.dataset.ref ?? "");
    if (s) navigate(`/doc/${s.docId}?chunk=${encodeURIComponent(s.chunkId)}`);
  };

  return (
    <div className="page page-report">
      <header className="doc-head">
        <Link to="/reports" className="back-link"><Icon name="back" size={16} /> التقارير</Link>
        <h1 dir="auto">{rep.title}</h1>
        <p className="doc-meta">
          {STATUS[rep.status]}{rep.wordCount ? ` · ${wordsCount(rep.wordCount)}` : ""} · {sourcesCount(rep.sources.length)}{rep.model ? <> · <bdi dir="ltr">{rep.model}</bdi></> : null} · {ago(rep.createdAt)}
        </p>
        <div className="doc-actions">
          {busy(rep) && <Button size="sm" icon="stop" onClick={() => void api.reports.cancel(rep.id).then(r.reload)}>إيقاف</Button>}
          {rep.status === "ready" && (
            <>
              <Button size="sm" icon="download" onClick={() => void api.reports.download(rep.id, "md", rep.title).catch((e) => toast(errorText(e)))}>Markdown</Button>
              <Button size="sm" icon="download" variant="quiet" onClick={() => void api.reports.download(rep.id, "html", rep.title).catch((e) => toast(errorText(e)))}>HTML</Button>
              <Button size="sm" icon="copy" variant="quiet" onClick={() => void navigator.clipboard.writeText(rep.contentMd ?? "").then(() => toast("نُسخ التقرير."))}>نسخ</Button>
            </>
          )}
          {(rep.status === "error" || rep.status === "cancelled") && (
            <Button size="sm" icon="refresh" onClick={() => void api.reports.create({ topic: rep.topic, title: rep.title }).then(({ id: nid }) => navigate(`/reports/${nid}`))}>أعد الكتابة</Button>
          )}
          <Button size="sm" icon="trash" variant="quiet" onClick={() => setConfirm(true)}>حذف</Button>
        </div>
        <Confirm open={confirm} onClose={() => setConfirm(false)} title="حذف التقرير" body={`سيُحذف «${rep.title}» نهائيًا.`} action="احذف" onConfirm={() => void api.reports.remove(rep.id).then(() => navigate("/reports"))} />
      </header>

      {busy(rep) && (
        <div className="pipeline" role="status" aria-live="polite">
          <strong>{rep.stageDetail ?? "جارٍ الكتابة…"}</strong>
          <ol>{STAGES.map(([k, l], i) => <li key={k} className={i < stageAt ? "is-done" : i === stageAt ? "is-now" : ""}>{l}{k === "write" && rep.outline.length ? ` (${num(rep.sectionsProgress)}/${num(rep.outline.length)})` : ""}</li>)}</ol>
        </div>
      )}
      {rep.status === "error" && <ErrorNote error={{ message: rep.error ?? "تعذّرت كتابة التقرير." }} />}

      <div className="reader-layout">
        {wide && toc.length > 1 && (
          <nav className="outline" aria-label="أقسام التقرير">
            <p className="outline-title">الأقسام</p>
            <ol>{toc.map((h) => <li key={h.id} className={h.level === 3 ? "sub" : ""}><a href={`#${h.id}`} onClick={(e) => { e.preventDefault(); document.getElementById(h.id)?.scrollIntoView({ behavior: "smooth" }); }}>{h.text}</a></li>)}</ol>
          </nav>
        )}
        <div>
          {rep.contentMd ? <article className="reading prose" dir="auto" onClick={onCite} dangerouslySetInnerHTML={{ __html: html }} /> : busy(rep) ? <Placeholder lines={8} block /> : null}
          {rep.sources.length > 0 && rep.status === "ready" && (
            <section className="sources-list">
              <h2>المصادر</h2>
              <ol>
                {rep.sources.map((s) => (
                  <li key={s.ref}><span className="ref-badge">{s.ref}</span> <Link to={`/doc/${s.docId}?chunk=${encodeURIComponent(s.chunkId)}`} dir="auto">{s.title}</Link>{s.page !== null && <span className="muted small"> · ص {num(s.page)}</span>}<p className="muted small" dir="auto">{s.snippet}</p></li>
                ))}
              </ol>
            </section>
          )}
          {rep.related.length > 0 && (
            <section className="sources-list">
              <h2>مستندات ذات صلة</h2>
              <ul>{rep.related.map((d) => <li key={d.docId}><Link to={`/doc/${d.docId}`} dir="auto">{d.title}</Link></li>)}</ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
