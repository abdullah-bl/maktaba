/* /records/:id — fields, text reader, labels (accept / reject / assign), related records. */
import { useState } from "react";
import { api } from "../lib/api";
import { chunksCount, date, dateTime, errorText, LINK_KIND, num, pagesCount, pct, valueText } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link } from "../lib/router";
import type { RecordChunk, RecordDetail } from "../lib/types";
import { Button, ErrorNote, Icon, Placeholder, toast } from "../components/ui";
import { RecordStatusBadge } from "./Dataset";

const LANG: Record<string, string> = { ar: "العربية", en: "الإنجليزية", mixed: "مختلطة" };

export function RecordPage({ id }: { id: string }) {
  const rec = useAsync(() => api.records.get(id), [id], { pollMs: 1500, keepPolling: (r) => r.status === "pending" || r.status === "processing" });
  useDocumentTitle(rec.data?.title ?? "سجل");

  if (rec.error && !rec.data)
    return (
      <div className="page">
        <Link to="/" className="back-link"><Icon name="back" size={16} />خريطة البيانات</Link>
        <ErrorNote error={rec.error} onRetry={rec.reload} />
      </div>
    );
  if (!rec.data)
    return (
      <div className="page" aria-busy="true">
        <Placeholder lines={3} />
        <Placeholder lines={12} block />
      </div>
    );
  const r = rec.data;

  return (
    <div className="page">
      <Link to={`/datasets/${r.datasetId}`} className="back-link"><Icon name="back" size={16} /><bdi>{r.datasetName}</bdi></Link>
      <header className="record-head">
        <h1 dir="auto">{r.title || "بلا عنوان"}</h1>
        <p className="muted meta-wrap">
          <RecordStatusBadge status={r.status} />
          <span><bdi>{r.sourceName}</bdi> · <bdi>{r.datasetName}</bdi></span>
          <span>المعرّف <bdi className="mono" dir="ltr">{r.externalId}</bdi></span>
          {r.date && <span>{date(r.date)}</span>}
          {r.language && <span>{LANG[r.language]}</span>}
          {r.pageCount !== null && <span>{pagesCount(r.pageCount)}</span>}
          <span>{chunksCount(r.chunkCount)}</span>
        </p>
        <div className="head-actions">
          {r.fileUrl && <a href={r.fileUrl} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm"><Icon name="external" size={16} />افتح الأصل</a>}
          <Link to={`/explore?q=${encodeURIComponent(r.title)}`} className="btn btn-quiet btn-sm"><Icon name="search" size={16} />ابحث عن المشابه</Link>
        </div>
        {r.error && <div className="notice notice-error" role="alert"><Icon name="alert" /><span dir="auto">{r.stage ? `${r.stage}: ` : ""}{r.error}</span></div>}
        {r.removedAt && <div className="notice notice-warn" role="status"><Icon name="alert" /><span>لم يعد هذا السجل في المصدر منذ {dateTime(r.removedAt)}.</span></div>}
      </header>

      <div className="record-layout">
        <div className="record-main">
          <section aria-labelledby="fields-title" className="panel">
            <h2 id="fields-title" className="panel-title">الحقول</h2>
            <dl className="kv kv-fields">
              {Object.entries(r.fields).map(([k, v]) => (
                <div key={k} className="kv-row">
                  <dt><bdi className="mono" dir="ltr">{k}</bdi></dt>
                  <dd>{typeof v === "object" && v !== null ? <pre className="json" dir="ltr">{JSON.stringify(v, null, 2)}</pre> : <bdi title={typeof v === "string" ? v : undefined}>{valueText(k, v)}</bdi>}</dd>
                </div>
              ))}
            </dl>
          </section>
          <Reader id={r.id} />
        </div>
        <aside className="record-side">
          <LabelsPanel r={r} onChanged={rec.reload} />
          {r.entities.length > 0 && (
            <section className="panel">
              <h2 className="panel-title">الكيانات</h2>
              <div className="chip-row">
                {r.entities.map((e) => (
                  <Link key={e.id} to={`/explore?q=${encodeURIComponent(e.name)}`} className="chip" title={e.type}>{e.name}</Link>
                ))}
              </div>
            </section>
          )}
          <RelatedPanel id={r.id} count={r.linkCount} />
        </aside>
      </div>
    </div>
  );
}

function Reader({ id }: { id: string }) {
  const first = useAsync(() => api.records.read(id, 0, 30), [id]);
  const [more, setMore] = useState<RecordChunk[]>([]);
  const [loading, setLoading] = useState(false);
  const chunks = [...(first.data?.chunks ?? []), ...more];
  const total = first.data?.total ?? 0;
  const loadMore = async () => {
    setLoading(true);
    try {
      const r = await api.records.read(id, chunks.length, 30);
      setMore((m) => [...m, ...r.chunks]);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setLoading(false);
    }
  };
  let lastPage: number | null = null;
  return (
    <section aria-labelledby="text-title" className="reader">
      <div className="section-head">
        <h2 id="text-title">النص</h2>
        {total > 0 && <span className="muted small">{chunksCount(total)} في الفهرس</span>}
      </div>
      {first.error ? (
        <ErrorNote error={first.error} onRetry={first.reload} />
      ) : !first.data ? (
        <Placeholder lines={8} />
      ) : chunks.length === 0 ? (
        <p className="muted">لا نص مفهرس لهذا السجل. حقوله وحدها متاحة للاستعلام.</p>
      ) : (
        <div className="reading" dir="auto">
          {chunks.map((c) => {
            const mark = c.page !== null && c.page !== lastPage ? c.page : null;
            lastPage = c.page;
            return (
              <div key={c.ordinal} className="chunk" id={`chunk-${c.ordinal}`}>
                {mark !== null && <div className="page-mark">صفحة {num(mark)}</div>}
                {c.sectionPath && <p className="chunk-section">{c.sectionPath}</p>}
                <p>{c.text}</p>
              </div>
            );
          })}
          {chunks.length < total && (
            <div className="reading-more"><Button busy={loading} onClick={() => void loadMore()}>اعرض بقية النص</Button></div>
          )}
        </div>
      )}
    </section>
  );
}

function LabelsPanel({ r, onChanged }: { r: RecordDetail; onChanged: () => void }) {
  const labels = useAsync(() => api.labels.list(), []);
  const [pick, setPick] = useState("");
  const shown = r.labels.filter((l) => l.status !== "rejected");
  const review = async (rlId: string, accept: boolean) => {
    try {
      await api.labels.review(rlId, accept);
      onChanged();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const assign = async () => {
    if (!pick) return;
    try {
      await api.labels.assign(r.id, pick);
      setPick("");
      onChanged();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const available = (labels.data ?? []).filter((l) => !shown.some((x) => x.labelId === l.id));
  return (
    <section className="panel">
      <h2 className="panel-title">التصنيفات</h2>
      {shown.length === 0 ? (
        <p className="muted small">لا تصنيف لهذا السجل بعد.</p>
      ) : (
        <ul className="rl-list">
          {shown.map((l) => (
            <li key={l.id} className={l.status === "suggested" ? "is-suggested" : undefined}>
              <span className="rl-name">
                <strong>{l.name}</strong>
                <span className="muted small">{l.status === "suggested" ? `مقترح · ${pct(l.score)}` : l.origin === "user" ? "أضفته يدويًا" : `مقبول · ${pct(l.score)}`}</span>
              </span>
              {l.status === "suggested" ? (
                <span className="rl-actions">
                  <Button size="sm" variant="secondary" icon="check" onClick={() => void review(l.id, true)}>اقبل</Button>
                  <Button size="sm" variant="quiet" icon="x" onClick={() => void review(l.id, false)}>ارفض</Button>
                </span>
              ) : (
                <Button size="sm" variant="quiet" onClick={() => void review(l.id, false)}>أزل</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="assign-row">
        <select aria-label="اختر تصنيفًا" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">اختر تصنيفًا…</option>
          {available.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <Button size="sm" icon="tag" disabled={!pick} onClick={() => void assign()}>صنّف</Button>
      </div>
    </section>
  );
}

function RelatedPanel({ id, count }: { id: string; count: number }) {
  const rel = useAsync(() => api.records.related(id, 12), [id]);
  return (
    <section className="panel">
      <h2 className="panel-title">سجلات مرتبطة {count > 0 && <span className="muted small">({num(count)})</span>}</h2>
      {rel.error ? (
        <ErrorNote error={rel.error} onRetry={rel.reload} />
      ) : !rel.data ? (
        <Placeholder lines={4} />
      ) : rel.data.items.length === 0 ? (
        <p className="muted small">لا سجلات مرتبطة بعد.</p>
      ) : (
        <ul className="related-list">
          {rel.data.items.map((x) => (
            <li key={`${x.record.id}-${x.kind}`}>
              <span className={`link-kind kind-${x.kind}`}>{LINK_KIND[x.kind] ?? x.kind}</span>
              <div>
                <Link to={`/records/${x.record.id}`} dir="auto">{x.record.title || "بلا عنوان"}</Link>
                {x.why && <p className="muted small" dir="auto">{x.why}</p>}
              </div>
              <span className="muted small nums">{pct(x.score)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
