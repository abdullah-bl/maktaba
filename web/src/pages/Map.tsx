/* / — خريطة البيانات: the overall shape of the lake (CONTRACT §5, DATA_LAKE_PLAN §3). */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, isNetworkError } from "../lib/api";
import {
  ago,
  datasetsCount,
  every,
  freshness,
  LINK_KIND,
  LINK_KINDS,
  num,
  pct,
  recordsCount,
  RUN_STATUS,
  SOURCE_ICON,
  SOURCE_KIND,
  sourcesCount,
} from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate } from "../lib/router";
import type { DatasetLink, DatasetSummary, LinkKind, Overview, SourceSummary, SyncRun } from "../lib/types";
import { Chip, Empty, ErrorNote, Icon, Meter, Notice, Placeholder, Status } from "../components/ui";

export function MapPage() {
  useDocumentTitle("خريطة البيانات");
  const o = useAsync(() => api.lake.overview(), [], {
    pollMs: 2500,
    keepPolling: (d) => d.sources.some((s) => s.status === "syncing") || d.totals.pending > 0,
  });

  if (o.error && !o.data)
    return (
      <div className="page">
        <header className="page-head"><h1>خريطة البيانات</h1></header>
        <ErrorNote error={o.error} onRetry={o.reload} />
        {isNetworkError(o.error) && <p className="muted small">شغّل الخادم المحلي (<bdi dir="ltr" className="mono">bun run dev</bdi>) ثم أعد المحاولة.</p>}
      </div>
    );
  if (!o.data) return <MapSkeleton />;
  const d = o.data;
  if (d.totals.sources === 0) return <MapEmpty />;

  const failing = d.sources.filter((s) => s.status === "error");
  return (
    <div className="page page-map">
      <header className="page-head">
        <div>
          <h1>خريطة البيانات</h1>
          <p className="muted">
            {sourcesCount(d.totals.sources)} · {datasetsCount(d.totals.datasets)} · {recordsCount(d.totals.records)}
          </p>
        </div>
        <Link to="/sources/new" className="btn btn-primary btn-md"><Icon name="plus" />أضف مصدرًا</Link>
      </header>

      {failing.length > 0 && (
        <Notice tone="warn">
          {failing.length === 1 ? (
            <>تعذّرت آخر مزامنة لـ <Link to={`/sources/${failing[0]!.id}`}>{failing[0]!.name}</Link>. البيانات المعروضة منه من آخر مزامنة نجحت.</>
          ) : (
            <>تعذّرت آخر مزامنة لـ {num(failing.length)} مصادر. راجع قسم «صحة المزامنة» أدناه.</>
          )}
        </Notice>
      )}

      <Totals d={d} />

      <section className="map-section" aria-labelledby="map-title">
        <div className="section-head">
          <h2 id="map-title">المصادر ومجموعات البيانات والروابط بينها</h2>
        </div>
        <LakeMap sources={d.sources} datasets={d.datasets} links={d.datasetLinks} />
      </section>

      <div className="map-lower">
        <SyncHealth sources={d.sources} runs={d.recentRuns} />
        <LabelDistribution labels={d.labels} />
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- totals */

function Totals({ d }: { d: Overview }) {
  const t = d.totals;
  const share = t.records ? t.embedded / t.records : 0;
  const tiles: { label: string; value: string; note?: string; tone?: string; to?: string }[] = [
    { label: "المصادر", value: num(t.sources), to: "/sources" },
    { label: "مجموعات البيانات", value: num(t.datasets) },
    { label: "السجلات", value: num(t.records), to: "/explore" },
    { label: "المقاطع المفهرسة", value: num(t.chunks) },
    { label: "مضمّنة", value: num(t.embedded), note: t.records ? `${pct(share)} من السجلات` : undefined },
    { label: "في الانتظار", value: num(t.pending), tone: t.pending ? "busy" : undefined },
    { label: "أخطاء", value: num(t.errors), tone: t.errors ? "error" : undefined },
    { label: "التصنيفات", value: num(t.labels), to: "/labels" },
  ];
  return (
    <dl className="totals" aria-label="الأعداد">
      {tiles.map((x) => {
        const body = (
          <>
            <dt>{x.label}</dt>
            <dd className={x.tone ? `tone-${x.tone}` : undefined}>{x.value}</dd>
            {x.note && <dd className="totals-note">{x.note}</dd>}
          </>
        );
        return x.to ? (
          <Link key={x.label} to={x.to} className="totals-tile is-link">{body}</Link>
        ) : (
          <div key={x.label} className="totals-tile">{body}</div>
        );
      })}
    </dl>
  );
}

/* -------------------------------------------------------------------- map */

const ROW_H = 64;
const ROW_GAP = 10;
const GROUP_GAP = 22;

type Pos = { y: number; h: number };

/**
 * Sources (inline-start column) → datasets (middle column); dataset ↔ dataset links as arcs in the
 * inline-end band, styled by kind. HTML nodes over one SVG of edges, so Arabic text sets natively.
 * Coordinates are computed along the inline axis and flipped to physical x for the SVG (RTL).
 */
function LakeMap({ sources, datasets, links }: { sources: SourceSummary[]; datasets: DatasetSummary[]; links: DatasetLink[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(960);
  const [hover, setHover] = useState<string | null>(null);
  const [edge, setEdge] = useState<number | null>(null);
  const [kinds, setKinds] = useState<LinkKind[]>(LINK_KINDS);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const narrow = w < 640;
  const srcW = narrow ? Math.round(w * 0.31) : Math.min(260, Math.round(w * 0.26));
  const gap = narrow ? 16 : 64;
  const dsW = narrow ? Math.round(w * 0.5) : Math.min(310, Math.round(w * 0.31));
  const dsX = srcW + gap;
  const arcX = dsX + dsW;
  const arcRoom = Math.max(0, w - arcX - 12);

  const layout = useMemo(() => {
    const ds = new Map<string, Pos>();
    const src = new Map<string, Pos>();
    let y = 4;
    for (const s of sources) {
      const mine = datasets.filter((d) => d.sourceId === s.id);
      const start = y;
      if (!mine.length) y += ROW_H + ROW_GAP;
      for (const d of mine) {
        ds.set(d.id, { y, h: ROW_H });
        y += ROW_H + ROW_GAP;
      }
      const span = y - ROW_GAP - start;
      const h = Math.max(ROW_H, Math.min(span, 92));
      src.set(s.id, { y: start + (span - h) / 2, h });
      y += GROUP_GAP - ROW_GAP;
    }
    return { ds, src, height: Math.max(y, ROW_H + 8) };
  }, [sources, datasets]);

  const visible = links.filter((l) => kinds.includes(l.kind) && layout.ds.has(l.fromDatasetId) && layout.ds.has(l.toDatasetId));
  const byId = new Map(datasets.map((d) => [d.id, d] as const));
  const px = (inline: number) => w - inline; // inline offset → physical x (RTL)

  const touches = (l: DatasetLink) => hover === l.fromDatasetId || hover === l.toDatasetId;
  const related = new Set<string>();
  if (hover) {
    for (const l of visible) if (touches(l)) related.add(l.fromDatasetId), related.add(l.toDatasetId);
    const d = byId.get(hover);
    if (d) related.add(d.sourceId);
    for (const d of datasets) if (d.sourceId === hover) related.add(d.id);
    related.add(hover);
  }
  const dim = (id: string) => hover !== null && !related.has(id);

  // Arc depth: deeper for links that span more rows; same-pair links of other kinds nest outside.
  const pairSeen = new Map<string, number>();
  const arcs = visible.map((l, i) => {
    const a = layout.ds.get(l.fromDatasetId)!;
    const b = layout.ds.get(l.toDatasetId)!;
    const y1 = a.y + a.h / 2 + (l.kind === "field" ? -10 : l.kind === "entity" ? 0 : 10);
    const y2 = b.y + b.h / 2 + (l.kind === "field" ? -10 : l.kind === "entity" ? 0 : 10);
    const pair = [l.fromDatasetId, l.toDatasetId].sort().join("|");
    const nth = pairSeen.get(pair) ?? 0;
    pairSeen.set(pair, nth + 1);
    const depth = Math.max(8, Math.min(arcRoom - 6, (narrow ? 8 : 30) + Math.abs(y2 - y1) * (narrow ? 0.08 : 0.55) + nth * (narrow ? 4 : 18)));
    const x0 = px(arcX + 2);
    const xc = px(arcX + 2 + depth);
    const d = `M ${x0} ${y1} C ${xc} ${y1}, ${xc} ${y2}, ${x0} ${y2}`;
    return { l, i, d, mid: { x: px(arcX + 2 + depth * 0.75), y: (y1 + y2) / 2 } };
  });

  const active = edge !== null ? arcs[edge] : null;

  return (
    <div className="lake-map-wrap">
      <div className="map-toolbar">
        <div className="chip-row" role="group" aria-label="أنواع الروابط المعروضة">
          {LINK_KINDS.map((k) => (
            <Chip key={k} active={kinds.includes(k)} onClick={() => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k])}>
              <LegendLine kind={k} /> {LINK_KIND[k]}
            </Chip>
          ))}
        </div>
        <span className="muted small">مرّر المؤشر على عقدة لإبراز روابطها، وانقر لفتحها.</span>
      </div>

      <div ref={wrap} className={`lake-map${narrow ? " is-narrow" : ""}`} style={{ blockSize: layout.height }} onMouseLeave={() => setHover(null)}>
        <svg className="lake-edges" width={w} height={layout.height} aria-hidden="true">
          {sources.map((s) => {
            const sp = layout.src.get(s.id)!;
            return datasets
              .filter((d) => d.sourceId === s.id)
              .map((d) => {
                const dp = layout.ds.get(d.id)!;
                const x1 = px(srcW);
                const x2 = px(dsX);
                const y1 = sp.y + sp.h / 2;
                const y2 = dp.y + dp.h / 2;
                const mx = (x1 + x2) / 2;
                return (
                  <path
                    key={`${s.id}-${d.id}`}
                    className={`edge-own${dim(d.id) ? " is-dim" : ""}${hover === d.id || hover === s.id ? " is-hot" : ""}`}
                    d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  />
                );
              });
          })}
          {arcs.map(({ l, i, d }) => (
            <g key={l.id ?? i}>
              <path
                className={`edge edge-${l.kind}${hover && !touches(l) ? " is-dim" : ""}${(hover && touches(l)) || edge === i ? " is-hot" : ""}`}
                d={d}
                style={l.kind === "semantic" ? { strokeWidth: 1.2 + l.score * 1.8 } : undefined}
              />
              <path
                className="edge-hit"
                d={d}
                onMouseEnter={() => setEdge(i)}
                onMouseLeave={() => setEdge((e) => (e === i ? null : e))}
                onClick={() => navigate(`/datasets/${l.fromDatasetId}`)}
              />
            </g>
          ))}
        </svg>

        {sources.map((s) => {
          const p = layout.src.get(s.id)!;
          return (
            <Link
              key={s.id}
              to={`/sources/${s.id}`}
              className={`map-node map-source is-${s.status}${dim(s.id) ? " is-dim" : ""}`}
              style={{ insetBlockStart: p.y, blockSize: p.h, inlineSize: srcW }}
              onMouseEnter={() => setHover(s.id)}
              onFocus={() => setHover(s.id)}
              onBlur={() => setHover(null)}
            >
              <span className="map-node-icon"><Icon name={SOURCE_ICON[s.kind]} size={16} /></span>
              <span className="map-node-body">
                <strong>{s.name}</strong>
                <span className="map-node-meta">
                  {SOURCE_KIND[s.kind]} · {s.status === "syncing" ? <span className="tone-busy">جارٍ المزامنة…</span> : s.status === "error" ? <span className="tone-error">تعذّرت المزامنة</span> : ago(s.lastSyncAt)}
                </span>
              </span>
            </Link>
          );
        })}

        {datasets.map((d) => {
          const p = layout.ds.get(d.id);
          if (!p) return null;
          const share = d.recordCount ? d.embeddedCount / d.recordCount : 0;
          return (
            <Link
              key={d.id}
              to={`/datasets/${d.id}`}
              className={`map-node map-dataset${dim(d.id) ? " is-dim" : ""}${hover === d.id ? " is-hover" : ""}`}
              style={{ insetBlockStart: p.y, blockSize: p.h, insetInlineStart: dsX, inlineSize: dsW }}
              onMouseEnter={() => setHover(d.id)}
              onFocus={() => setHover(d.id)}
              onBlur={() => setHover(null)}
            >
              <span className="map-node-icon"><Icon name={d.kind === "documents" ? "doc" : "table"} size={16} /></span>
              <span className="map-node-body">
                <strong><bdi>{d.name}</bdi></strong>
                <span className="map-node-meta">
                  {recordsCount(d.recordCount)}
                  {d.pendingCount > 0 && <span className="tone-busy"> · {num(d.pendingCount)} في الانتظار</span>}
                  {d.errorCount > 0 && <span className="tone-error"> · {num(d.errorCount)} تعذّر</span>}
                </span>
                {d.embed ? <Meter value={share} label={`مضمّن ${pct(share)}`} /> : <span className="map-node-meta">بلا تضمين</span>}
              </span>
            </Link>
          );
        })}

        {active && (
          <div className="map-tip" role="tooltip" style={{ insetInlineStart: Math.max(8, w - active.mid.x - 10), insetBlockStart: active.mid.y }}>
            <EdgeTip l={active.l} from={byId.get(active.l.fromDatasetId)} to={byId.get(active.l.toDatasetId)} />
          </div>
        )}
      </div>

      {links.length === 0 ? (
        <p className="muted small map-foot">لا روابط بين المجموعات بعد. تُحسب بعد كل مزامنة من تطابق الحقول والكيانات المشتركة والتشابه الدلالي.</p>
      ) : (
        <details className="map-foot link-table-wrap">
          <summary>كل الروابط بين المجموعات ({num(links.length)})</summary>
          <ul className="link-table">
            {links.map((l, i) => (
              <li key={l.id ?? i}>
                <span className={`link-kind kind-${l.kind}`}>{LINK_KIND[l.kind]}</span>
                <LinkExpr
                  from={{ id: l.fromDatasetId, name: byId.get(l.fromDatasetId)?.name ?? l.fromDatasetId, field: l.fromField }}
                  to={{ id: l.toDatasetId, name: byId.get(l.toDatasetId)?.name ?? l.toDatasetId, field: l.toField }}
                />
                <span className="muted small">{recordsCount(l.count)} · {pct(l.score)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function EdgeTip({ l, from, to }: { l: DatasetLink; from?: DatasetSummary; to?: DatasetSummary }) {
  return (
    <>
      <strong>{LINK_KIND[l.kind]}</strong>
      <LinkExpr from={{ name: from?.name ?? "", field: l.fromField }} to={{ name: to?.name ?? "", field: l.toField }} />
      <span className="muted">
        {l.kind === "field" ? `${recordsCount(l.count)} متطابقة` : l.kind === "entity" ? `${recordsCount(l.count)} تشترك في كيانات` : `${recordsCount(l.count)} متشابهة`} · {pct(l.score)}
      </span>
    </>
  );
}

type End = { id?: string; name: string; field: string | null };
/**
 * "orders.customer_id ↔ customers.id". With field names the expression is technical, so it is set
 * LTR as one isolated run; without fields it is just the two names in reading order.
 */
export function LinkExpr({ from, to }: { from: End; to: End }) {
  const end = (e: End) => (
    <>
      {e.id ? <Link to={`/datasets/${e.id}`}><bdi>{e.name}</bdi></Link> : <bdi>{e.name}</bdi>}
      {e.field && <span className="mono">.{e.field}</span>}
    </>
  );
  if (!from.field && !to.field)
    return <span className="link-expr">{end(from)} ↔ {end(to)}</span>;
  return <span className="link-expr is-ltr" dir="ltr">{end(from)} ↔ {end(to)}</span>;
}

function LegendLine({ kind }: { kind: LinkKind }) {
  return (
    <svg width="22" height="8" aria-hidden="true" className="legend-line">
      <path className={`edge edge-${kind}`} d="M1 4 H21" />
    </svg>
  );
}

/* ------------------------------------------------------------ sync health */

function SyncHealth({ sources, runs }: { sources: SourceSummary[]; runs: SyncRun[] }) {
  const names = new Map(sources.map((s) => [s.id, s.name] as const));
  return (
    <section className="panel" aria-labelledby="health-title">
      <div className="section-head">
        <h2 id="health-title">صحة المزامنة</h2>
        <Link to="/sources" className="small">كل المصادر</Link>
      </div>
      <ul className="health-list">
        {sources.map((s) => {
          const f = freshness(s.lastSyncAt, s.schedule?.everyMinutes);
          const run = s.lastRun;
          return (
            <li key={s.id}>
              <div className="health-row">
                <Link to={`/sources/${s.id}`} className="health-name"><Icon name={SOURCE_ICON[s.kind]} size={16} /> {s.name}</Link>
                {s.status === "syncing" ? (
                  <Status tone="busy">جارٍ المزامنة</Status>
                ) : s.status === "error" ? (
                  <Status tone="error">تعذّرت</Status>
                ) : f === "fresh" ? (
                  <Status tone="ok">حديث</Status>
                ) : f === "stale" ? (
                  <Status tone="warn" title="لم تُزامَن خلال ضعف مدة جدولها">قديم</Status>
                ) : (
                  <Status tone="quiet">لم يُزامَن</Status>
                )}
              </div>
              <p className="muted small">
                آخر مزامنة {ago(s.lastSyncAt)}
                {run && run.status !== "running" && <> · {num(run.counts.added)} جديد، {num(run.counts.updated)} معدّل{run.counts.failed ? `، ${num(run.counts.failed)} تعذّر` : ""}</>}
                {s.schedule && s.enabled ? <> · {every(s.schedule.everyMinutes)}{s.nextRunAt ? (s.nextRunAt < Date.now() ? "، التالية متأخرة" : `، التالية ${ago(s.nextRunAt)}`) : ""}</> : <> · يدوية فقط</>}
              </p>
              {s.lastError && <p className="health-error" dir="auto">{s.lastError}</p>}
            </li>
          );
        })}
      </ul>
      {runs.length > 0 && (
        <details className="recent-runs">
          <summary>آخر التشغيلات</summary>
          <ol>
            {runs.map((r) => (
              <li key={r.id}>
                <span className={`run-dot run-${r.status}`} aria-hidden="true" />
                <Link to={`/sources/${r.sourceId}?run=${r.id}`}>{names.get(r.sourceId) ?? r.sourceId}</Link>
                <span className="muted small">{RUN_STATUS[r.status]} · {ago(r.startedAt)}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------- labels */

function LabelDistribution({ labels }: { labels: { id: string; name: string; count: number }[] }) {
  const max = Math.max(1, ...labels.map((l) => l.count));
  return (
    <section className="panel" aria-labelledby="labels-title">
      <div className="section-head">
        <h2 id="labels-title">توزيع التصنيفات</h2>
        <Link to="/labels" className="small">إدارة التصنيفات</Link>
      </div>
      {labels.length === 0 ? (
        <p className="muted small">لا تصنيفات بعد. أنشئ تصنيفًا أو اطلب اقتراحات من عينات مجموعة.</p>
      ) : (
        <ul className="bars">
          {labels.map((l) => (
            <li key={l.id}>
              <Link to={`/labels?label=${l.id}`} className="bar-row">
                <span className="bar-name">{l.name}</span>
                <span className="bar-track"><span style={{ inlineSize: `${(l.count / max) * 100}%` }} /></span>
                <span className="bar-value">{num(l.count)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ----------------------------------------------------------- empty, skeleton */

function MapEmpty() {
  return (
    <div className="page page-map">
      <header className="page-head"><h1>خريطة البيانات</h1></header>
      <div className="map-empty">
        <Empty
          title="المخزن فارغ. أضف أول مصدر وستظهر هنا بياناتك والروابط بينها."
          action={
            <div className="dialog-actions">
              <Link to="/sources/new" className="btn btn-primary btn-md"><Icon name="plus" />أضف مصدرًا</Link>
              <Link to="/agents" className="btn btn-secondary btn-md"><Icon name="agent" />اربط وكيلًا</Link>
            </div>
          }
        >
          <ol className="steps-strip">
            <li><span>1</span><strong>حدّد المصدر</strong>مجلد، قاعدة SQLite أو PostgreSQL، واجهة REST، روابط، أو ملفات ترفعها.</li>
            <li><span>2</span><strong>تُزامنه المكتبة على جدول</strong>تستنتج الـ schema، وتضمّن النص، وتصنّف السجلات، وتربط المجموعات ببعضها.</li>
            <li><span>3</span><strong>يستخدمه وكيلك عبر MCP</strong>يبحث ويستعلم ويقرأ ويستشهد بالسجلات، من هذا الجهاز فقط.</li>
          </ol>
        </Empty>
        <div className="kind-quick">
          {(["folder", "sqlite", "postgres", "rest_api", "url", "upload"] as const).map((k) => (
            <Link key={k} to={`/sources/new?kind=${k}`} className="chip"><Icon name={SOURCE_ICON[k]} size={16} /> {SOURCE_KIND[k]}</Link>
          ))}
        </div>
      </div>
    </div>
  );
}

function MapSkeleton() {
  return (
    <div className="page page-map" aria-busy="true">
      <header className="page-head"><h1>خريطة البيانات</h1></header>
      <div className="totals">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="totals-tile"><Placeholder lines={2} /></div>
        ))}
      </div>
      <div className="lake-map-wrap"><Placeholder lines={10} block /></div>
    </div>
  );
}
