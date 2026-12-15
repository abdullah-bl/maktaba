/* /search?q=…&collection=…&doc=… — grouped results with marker highlights (UI_SPEC §6.3). */
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { docsIn, kindLabel, ms, modelsCount, num, pagesCount, resultsCount } from "../lib/format";
import { useAsync, useDocumentTitle, useMedia } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { Hit, SearchResponse } from "../lib/types";
import { Button, Chip, Empty, ErrorNote, Highlighted, Icon, Notice, Placeholder } from "../components/ui";

const KINDS = ["pdf", "docx", "pptx", "xlsx", "html", "txt"];

export function SearchPage() {
  const { query } = useRoute();
  const q = query.get("q") ?? "";
  const collection = query.get("collection");
  const docId = query.get("doc");
  const [input, setInput] = useState(q);
  const [rerank, setRerank] = useState(true);
  const [kinds, setKinds] = useState<string[]>([]);
  const wide = useMedia("(min-width: 1100px)");
  useDocumentTitle(q ? `«${q}»` : "بحث");
  useEffect(() => setInput(q), [q]);

  const cols = useAsync(() => api.collections.list(), []);
  const res = useAsync<SearchResponse | null>(
    () => (q.trim() ? api.search.run({ query: q, collectionId: collection, docId: docId ?? undefined, rerank, limit: 40 }) : Promise.resolve(null)),
    [q, collection, docId, rerank],
  );
  const kindOf = useAsync(() => api.documents.list({ limit: 200 }).then((r) => new Map(r.items.map((d) => [d.id, d] as const))), []);

  const setParam = (k: string, v: string | null) => {
    const p = new URLSearchParams(query);
    if (v) p.set(k, v); else p.delete(k);
    navigate(`/search?${p}`);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (input.trim()) setParam("q", input.trim());
  };

  const data = res.data;
  const groups = (data?.documents ?? []).filter((g) => !kinds.length || kinds.includes(kindOf.data?.get(g.docId)?.kind ?? ""));
  const shownHits = groups.reduce((n, g) => n + g.hits.length, 0);
  const semanticDown = !!data && data.degraded.some((d) => d === "worker_down" || d === "bm25_only");

  return (
    <div className="page page-search">
      <form className="search-bar" onSubmit={submit} role="search">
        <Icon name="search" size={20} />
        <input value={input} onChange={(e) => setInput(e.target.value)} aria-label="البحث" dir="auto" placeholder="ابحث في المكتبة" />
        <Button type="submit" variant="primary" size="sm">ابحث</Button>
      </form>

      <div className="filters">
        <select aria-label="المجموعة" value={collection ?? ""} onChange={(e) => setParam("collection", e.target.value || null)}>
          <option value="">كل المجموعات</option>
          {cols.data?.items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <div className="chip-row" role="group" aria-label="نوع الملف">
          {KINDS.map((k) => (
            <Chip key={k} active={kinds.includes(k)} onClick={() => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k])}>
              {kindLabel(k)}
            </Chip>
          ))}
        </div>
        <label className="toggle">
          <input type="checkbox" checked={rerank} onChange={(e) => setRerank(e.target.checked)} />
          <span>إعادة الترتيب الدقيق</span>
        </label>
        {docId && (
          <Chip active onClick={() => setParam("doc", null)}>
            داخل مستند واحد <Icon name="x" size={14} />
          </Chip>
        )}
      </div>

      {!q.trim() ? (
        <Empty title="اكتب ما تبحث عنه في الحقل أعلاه." />
      ) : res.error ? (
        <ErrorNote error={res.error} onRetry={res.reload} />
      ) : res.loading && !data ? (
        <div className="results"><Placeholder lines={3} block /><Placeholder lines={3} block /><Placeholder lines={2} block /></div>
      ) : data ? (
        <div className="search-layout">
          <div className="results" aria-live="polite">
            <p className="meta-line">
              {resultsCount(shownHits)} {docsIn(groups.length)} · {ms(data.tookMs)} · {modelsCount(Object.keys(data.models).length)}
              {data.reranked ? " · مع إعادة الترتيب" : ""}
            </p>
            {semanticDown && <Notice tone="warn">البحث الدلالي غير متاح الآن — النتائج نصية فقط.</Notice>}
            {groups.length === 0 ? (
              <Empty title={`لا نتائج لـ«${q}».`}>
                <ul className="tips">
                  <li>جرّب كلمات أقل أو أعم.</li>
                  {(collection || kinds.length > 0 || docId) && <li>أزل عوامل التصفية.</li>}
                  <li><Link to={`/ask?q=${encodeURIComponent(q)}`}>اسأل المكتبة بدلًا من البحث</Link></li>
                </ul>
              </Empty>
            ) : (
              groups.map((g) => {
                const d = kindOf.data?.get(g.docId);
                return (
                  <section key={g.docId} className="result-group">
                    <header className="result-doc">
                      <Link to={`/doc/${g.docId}`} className="result-title" dir="auto">{g.title}</Link>
                      <span className="muted small">
                        {d ? kindLabel(d.kind) : ""}
                        {d?.pageCount ? ` · ${pagesCount(d.pageCount)}` : ""}
                        {d?.linkCount ? ` · ${num(d.linkCount)} وصلات` : ""}
                      </span>
                    </header>
                    <GroupHits hits={g.hits} q={q} />
                  </section>
                );
              })
            )}
          </div>
          {wide && groups.length > 0 && (
            <aside className="side-panel">
              <section className="panel">
                <h2 className="panel-title">اسأل عن هذه النتائج</h2>
                <p className="muted small">تُكتب الإجابة من المقاطع التي وجدها البحث، مع الإشارة إلى كل مصدر.</p>
                <Button variant="primary" icon="chat" onClick={() => navigate(`/ask?q=${encodeURIComponent(q)}${collection ? `&collection=${collection}` : ""}`)}>اسأل المكتبة</Button>
              </section>
              <section className="panel">
                <h2 className="panel-title">أفضل المستندات</h2>
                <ol className="best-docs">
                  {groups.slice(0, 6).map((g) => (
                    <li key={g.docId}>
                      <Link to={`/doc/${g.docId}`} dir="auto">{g.title}</Link>
                      <span className="score-bar" aria-label={`الصلة ${Math.round(g.bestScore * 100)}٪`}><span style={{ inlineSize: `${g.bestScore * 100}%` }} /></span>
                    </li>
                  ))}
                </ol>
              </section>
              <p className="models-line" dir="ltr">
                {Object.entries(data.models).map(([m, s]) => `${m}${s.ok ? "" : " ✕"}`).join(" · ")}
                {data.reranked ? " · reranker" : ""}
              </p>
            </aside>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Best hits first; three per document until the reader asks for more. */
function GroupHits({ hits, q }: { hits: Hit[]; q: string }) {
  const [all, setAll] = useState(false);
  const sorted = [...hits].sort((a, b) => b.score - a.score);
  const shown = all ? sorted : sorted.slice(0, 3);
  return (
    <>
      {shown.map((h) => <HitRow key={h.chunkId} hit={h} q={q} />)}
      {sorted.length > 3 && (
        <button type="button" className="link-btn more-hits" onClick={() => setAll(!all)}>
          {all ? "اعرض أقل" : `اعرض بقية النتائج من هذا المستند (${num(sorted.length - 3)})`}
        </button>
      )}
    </>
  );
}

function HitRow({ hit, q }: { hit: Hit; q: string }) {
  return (
    <Link to={`/doc/${hit.docId}?chunk=${encodeURIComponent(hit.chunkId)}&q=${encodeURIComponent(q)}`} className="hit">
      <p className="hit-snippet" dir="auto"><Highlighted text={hit.snippet} ranges={hit.highlights} /></p>
      <p className="hit-meta">
        {hit.page !== null && <span>ص {num(hit.page)}</span>}
        {hit.sectionPath && <span className="hit-section" dir="auto">{hit.sectionPath}</span>}
        <span className="ref-badge">{hit.ref}</span>
      </p>
    </Link>
  );
}
