/* /explore?q=… — hybrid search across datasets with filters (datasets, labels, date range). */
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { modelsCount, ms, num, pct, resultsCount } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { SearchResponse } from "../lib/types";
import { Button, Chip, Empty, ErrorNote, Highlighted, Icon, Notice, Placeholder } from "../components/ui";

const toDay = (ts: string | null) => (ts ? new Date(Number(ts)).toISOString().slice(0, 10) : "");
const fromDay = (v: string, end = false) => (v ? String(Date.parse(`${v}T${end ? "23:59:59" : "00:00:00"}`)) : null);

export function ExplorePage() {
  const { query } = useRoute();
  const q = query.get("q") ?? "";
  const dsIds = query.getAll("dataset");
  const labelIds = query.getAll("label");
  const from = query.get("from");
  const to = query.get("to");
  const [input, setInput] = useState(q);
  useDocumentTitle(q ? `«${q}»` : "استكشاف");
  useEffect(() => setInput(q), [q]);

  const datasets = useAsync(() => api.datasets.list(), []);
  const labels = useAsync(() => api.labels.list(), []);
  const key = query.toString();
  const res = useAsync<SearchResponse | null>(
    () =>
      q.trim()
        ? api.search.run({
            q: q.trim(),
            datasetIds: dsIds.length ? dsIds : undefined,
            labelIds: labelIds.length ? labelIds : undefined,
            from: from ? Number(from) : undefined,
            to: to ? Number(to) : undefined,
            limit: 40,
          })
        : Promise.resolve(null),
    [key],
  );

  const setParams = (mut: (p: URLSearchParams) => void) => {
    const p = new URLSearchParams(query);
    mut(p);
    navigate(`/explore?${p}`, { replace: true });
  };
  const toggle = (k: string, v: string) =>
    setParams((p) => {
      const all = p.getAll(k);
      p.delete(k);
      for (const x of all.includes(v) ? all.filter((y) => y !== v) : [...all, v]) p.append(k, x);
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = input.trim();
    const p = new URLSearchParams(query);
    if (v) p.set("q", v);
    else p.delete("q");
    navigate(`/explore?${p}`);
  };

  const data = res.data;
  const filtered = dsIds.length || labelIds.length || from || to;
  const dsCount = data ? new Set(data.hits.map((h) => h.datasetId)).size : 0;

  return (
    <div className="page page-explore">
      <header className="page-head"><div><h1>استكشاف</h1><p className="muted">بحث هجين في كل المجموعات: بالمعنى وبالكلمات معًا، والعربية مطبَّعة.</p></div></header>
      <form className="search-bar" onSubmit={submit} role="search">
        <Icon name="search" size={20} />
        <input value={input} onChange={(e) => setInput(e.target.value)} aria-label="البحث" dir="auto" placeholder="ابحث عن معنى أو كلمة: تأخر التوصيل في الرياض" autoFocus={!q} />
        <Button type="submit" variant="primary" size="sm">ابحث</Button>
      </form>

      <div className="filters">
        <div className="filter-group">
          <span className="filter-label">المجموعات</span>
          <div className="chip-row" role="group" aria-label="مجموعات البيانات">
            {datasets.data?.map((d) => (
              <Chip key={d.id} active={dsIds.includes(d.id)} onClick={() => toggle("dataset", d.id)}>
                <Icon name={d.kind === "documents" ? "doc" : "table"} size={14} /> <bdi>{d.name}</bdi>
              </Chip>
            ))}
            {datasets.data && !datasets.data.length && <span className="muted small">لا مجموعات بعد.</span>}
          </div>
        </div>
        {labels.data && labels.data.length > 0 && (
          <div className="filter-group">
            <span className="filter-label">التصنيفات</span>
            <div className="chip-row" role="group" aria-label="التصنيفات">
              {labels.data.map((l) => (
                <Chip key={l.id} active={labelIds.includes(l.id)} onClick={() => toggle("label", l.id)}>{l.name}</Chip>
              ))}
            </div>
          </div>
        )}
        <div className="filter-group">
          <span className="filter-label">التاريخ</span>
          <div className="date-range">
            <label>من <input type="date" value={toDay(from)} onChange={(e) => setParams((p) => { const v = fromDay(e.target.value); if (v) p.set("from", v); else p.delete("from"); })} /></label>
            <label>إلى <input type="date" value={toDay(to)} onChange={(e) => setParams((p) => { const v = fromDay(e.target.value, true); if (v) p.set("to", v); else p.delete("to"); })} /></label>
            {filtered ? <button type="button" className="link-btn" onClick={() => setParams((p) => { p.delete("dataset"); p.delete("label"); p.delete("from"); p.delete("to"); })}>امسح المرشحات</button> : null}
          </div>
        </div>
      </div>

      {!q.trim() ? (
        <Empty title="اكتب ما تبحث عنه في الحقل أعلاه.">
          البحث يشمل نصوص الملفات وحقول الجداول وعناصر الواجهات. للاستعلام الدقيق بالحقول افتح مجموعة البيانات واستخدم مرشحاتها.
        </Empty>
      ) : res.error ? (
        <ErrorNote error={res.error} onRetry={res.reload} />
      ) : !data ? (
        <div aria-busy="true">{Array.from({ length: 4 }, (_, i) => <Placeholder key={i} lines={3} block />)}</div>
      ) : (
        <>
          {data.degraded.length > 0 && (
            <Notice tone="warn">البحث الدلالي غير متاح الآن — النتائج نصية فقط.</Notice>
          )}
          <p className="meta-line" aria-live="polite">
            {resultsCount(data.hits.length)}
            {data.hits.length > 0 && ` في ${dsCount === 1 ? "مجموعة واحدة" : dsCount === 2 ? "مجموعتين" : `${num(dsCount)} مجموعات`}`} · {ms(data.latencyMs)}
            {data.models.length > 0 && <> · {modelsCount(data.models.length)} <bdi dir="ltr" className="mono">({data.models.join(" · ")})</bdi></>}
          </p>
          {data.hits.length === 0 ? (
            <Empty title="لا نتائج.">
              <ul className="tips">
                <li>جرّب كلمات أقل أو أعم.</li>
                {filtered ? <li>أزل بعض المرشحات.</li> : null}
                <li>تأكد أن المجموعة مزامنة ومضمّنة من صفحتها.</li>
              </ul>
            </Empty>
          ) : (
            <ol className="hits">
              {data.hits.map((h, i) => (
                <li key={`${h.recordId}-${h.chunkOrdinal ?? i}`}>
                  <div className="hit-head">
                    <Link to={`/records/${h.recordId}`} className="hit-title" dir="auto">{h.title || "بلا عنوان"}</Link>
                    <span className="muted small nums" title="درجة المطابقة">{pct(Math.min(1, h.score))}</span>
                  </div>
                  <p className="hit-snippet" dir="auto"><Highlighted text={h.snippet} ranges={h.highlights} /></p>
                  <p className="hit-meta">
                    <Link to={`/datasets/${h.datasetId}`}><bdi>{h.datasetName}</bdi></Link>
                    {h.page !== null && <span>صفحة {num(h.page)}</span>}
                    <span className="mono" dir="ltr">record:{h.recordId}</span>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}
