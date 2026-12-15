/* /graph — the link map: documents as nodes, links as edges (UI_SPEC §6.8). Canvas + d3-force. */
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { docsCount, LINK_KIND, linksCount } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { Graph } from "../lib/types";
import { Button, Chip, Empty, ErrorNote, Placeholder } from "../components/ui";

type N = SimulationNodeDatum & Graph["nodes"][number];
type E = SimulationLinkDatum<N> & Graph["edges"][number];

const KIND_COLOR: Record<string, string> = { semantic: "#1c6b47", cite: "#7d5300", entity: "#5b4a8a", manual: "#211d19" };

export function GraphPage() {
  useDocumentTitle("خريطة الروابط");
  const { query } = useRoute();
  const center = query.get("center");
  const [kinds, setKinds] = useState<string[]>(["semantic", "cite", "entity", "manual"]);
  const [col, setCol] = useState("");
  const cols = useAsync(() => api.collections.list(), []);
  const g = useAsync(() => api.graph.get({ centerId: center ?? undefined, collectionId: col || undefined, depth: center ? 2 : 1, kinds }), [center, col, kinds.join()]);
  const [sel, setSel] = useState<string | null>(center);

  const selected = g.data?.nodes.find((n) => n.docId === sel) ?? null;
  const neighbours = useMemo(() => {
    if (!g.data || !sel) return [];
    return g.data.edges.filter((e) => e.fromId === sel || e.toId === sel).map((e) => ({ e, other: g.data!.nodes.find((n) => n.docId === (e.fromId === sel ? e.toId : e.fromId)) })).filter((x) => x.other);
  }, [g.data, sel]);

  return (
    <div className="page page-graph">
      <header className="page-head">
        <div>
          <h1>خريطة الروابط</h1>
          {g.data && <p className="muted">{docsCount(g.data.nodes.length)} · {linksCount(g.data.edges.length)}{center ? " · حول مستند واحد" : ""}</p>}
        </div>
        {center && <Button variant="quiet" onClick={() => navigate("/graph")}>اعرض المكتبة كلها</Button>}
      </header>
      <div className="filters">
        <select aria-label="المجموعة" value={col} onChange={(e) => setCol(e.target.value)}>
          <option value="">كل المجموعات</option>
          {cols.data?.items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <div className="chip-row" role="group" aria-label="نوع الوصلة">
          {Object.entries(LINK_KIND).map(([k, l]) => (
            <Chip key={k} active={kinds.includes(k)} onClick={() => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k])}>
              <span className="swatch" style={{ background: KIND_COLOR[k] }} aria-hidden="true" /> {l}
            </Chip>
          ))}
        </div>
      </div>
      {g.error ? <ErrorNote error={g.error} onRetry={g.reload} /> : !g.data ? <Placeholder lines={8} block /> : !g.data.nodes.length ? (
        <Empty title="لا وصلات بعد. تظهر الخريطة عندما تُربط المستندات ببعضها." />
      ) : (
        <div className="graph-layout">
          <GraphCanvas graph={g.data} selected={sel} onSelect={setSel} />
          <aside className="panel graph-side" aria-live="polite">
            {selected ? (
              <>
                <h2 className="panel-title"><Link to={`/doc/${selected.docId}`} dir="auto">{selected.title}</Link></h2>
                {selected.summary && <p className="small" dir="auto">{selected.summary}</p>}
                <p className="muted small">{linksCount(selected.degree)}</p>
                <ul className="link-list">
                  {neighbours.map(({ e, other }) => (
                    <li key={other!.docId} className="link-row">
                      <span className={`link-kind kind-${e.kind}`}>{LINK_KIND[e.kind] ?? e.kind}</span>
                      <div className="link-main">
                        <button type="button" className="link-btn" onClick={() => setSel(other!.docId)} dir="auto">{other!.title}</button>
                        {e.why && <p className="muted small" dir="auto">{e.why}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
                <div className="dialog-actions">
                  <Button size="sm" variant="primary" onClick={() => navigate(`/doc/${selected.docId}`)}>افتح المستند</Button>
                  <Button size="sm" variant="quiet" onClick={() => navigate(`/graph?center=${selected.docId}`)}>ركّز عليه</Button>
                </div>
              </>
            ) : (
              <p className="muted">اختر مستندًا في الخريطة لترى وصلاته. اسحب لتحريك المشهد، ومرّر للتكبير.</p>
            )}
          </aside>
        </div>
      )}
      {g.data?.truncated && <p className="muted small">تعرض الخريطة أكثر المستندات ارتباطًا فقط.</p>}
    </div>
  );
}

function GraphCanvas({ graph, selected, onSelect }: { graph: Graph; selected: string | null; onSelect: (id: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({ k: 1, x: 0, y: 0, hover: null as N | null });
  const selRef = useRef(selected);
  selRef.current = selected;
  const drawRef = useRef<() => void>(() => {});
  const [hover, setHover] = useState<N | null>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    const nodes: N[] = graph.nodes.map((n) => ({ ...n }));
    const byId = new Map(nodes.map((n) => [n.docId, n]));
    const edges: E[] = graph.edges.filter((e) => byId.has(e.fromId) && byId.has(e.toId)).map((e) => ({ ...e, source: byId.get(e.fromId)!, target: byId.get(e.toId)! }));
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let w = 0, h = 0;
    const dpr = window.devicePixelRatio || 1;
    const radius = (n: N) => 5 + Math.sqrt(n.degree) * 2.4;
    // without a focus, label only the most-connected documents
    const topLabels = new Set([...nodes].sort((a, b) => b.degree - a.degree).slice(0, 7).map((n) => n.docId));
    let fitted = false;
    const fit = () => {
      if (!nodes.length || !w) return;
      const xs = nodes.map((n) => n.x!), ys = nodes.map((n) => n.y!);
      const bw = Math.max(...xs) - Math.min(...xs) + 120, bh = Math.max(...ys) - Math.min(...ys) + 80;
      const s = state.current;
      s.k = Math.min(1.6, Math.max(0.35, Math.min(w / bw, h / bh)));
      s.x = -((Math.max(...xs) + Math.min(...xs)) / 2) * s.k;
      s.y = -((Math.max(...ys) + Math.min(...ys)) / 2) * s.k;
    };
    const css = getComputedStyle(document.documentElement);
    const ink = css.getPropertyValue("--ink").trim() || "#1f1d1a";
    const muted = css.getPropertyValue("--ink-4").trim() || "#8c8276";
    const accent = css.getPropertyValue("--green").trim() || "#1c6b47";
    const paper = css.getPropertyValue("--paper-raised").trim() || "#fcfaf5";

    const draw = () => {
      const { k, x, y, hover: hv } = state.current;
      const sel = selRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.translate(w / 2 + x, h / 2 + y);
      ctx.scale(k, k);
      const focus = hv?.docId ?? sel;
      const near = new Set<string>();
      if (focus) for (const e of edges) { if (e.fromId === focus) near.add(e.toId); if (e.toId === focus) near.add(e.fromId); }
      for (const e of edges) {
        const s = e.source as N, t = e.target as N;
        const on = focus && (e.fromId === focus || e.toId === focus);
        ctx.globalAlpha = focus ? (on ? 0.9 : 0.08) : 0.35;
        ctx.strokeStyle = KIND_COLOR[e.kind] ?? muted;
        ctx.lineWidth = (on ? 2 : 1) / k + e.score * 1.2;
        ctx.setLineDash(e.kind === "semantic" ? [] : [4 / k, 3 / k]);
        ctx.beginPath(); ctx.moveTo(s.x!, s.y!); ctx.lineTo(t.x!, t.y!); ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const n of nodes) {
        const isSel = n.docId === sel, isFocus = n.docId === focus, isNear = near.has(n.docId);
        ctx.globalAlpha = focus && !isFocus && !isNear ? 0.25 : 1;
        ctx.fillStyle = isSel || isFocus ? accent : paper;
        ctx.strokeStyle = isSel || isFocus ? accent : ink;
        ctx.lineWidth = 1.4 / k;
        ctx.beginPath(); ctx.arc(n.x!, n.y!, radius(n), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.direction = "rtl";
      ctx.textAlign = "center";
      ctx.font = `${13 / Math.max(1, k * 0.8)}px "IBM Plex Sans Arabic", sans-serif`;
      for (const n of nodes) {
        const show = n.docId === focus || near.has(n.docId) || (!focus && (topLabels.has(n.docId) || k > 1.8));
        if (!show) continue;
        const label = n.title.length > 34 ? `${n.title.slice(0, 32)}…` : n.title;
        ctx.lineWidth = 4 / k; ctx.strokeStyle = paper; ctx.fillStyle = ink;
        ctx.strokeText(label, n.x!, n.y! + radius(n) + 14 / k);
        ctx.fillText(label, n.x!, n.y! + radius(n) + 14 / k);
      }
    };
    drawRef.current = draw;

    const resize = () => {
      const r = canvas.parentElement!.getBoundingClientRect();
      w = r.width; h = Math.max(420, Math.min(720, window.innerHeight - 260));
      canvas.width = w * dpr; canvas.height = h * dpr;
      canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
      if (fitted) fit();
      draw();
    };
    const sim = forceSimulation(nodes)
      .force("link", forceLink<N, E>(edges).distance((e) => 150 - e.score * 60).strength((e) => 0.05 + e.score * 0.25))
      .force("charge", forceManyBody().strength(-520))
      .force("center", forceCenter(0, 0))
      .force("x", forceX(0).strength(0.07))
      .force("y", forceY(0).strength(0.09))
      .force("collide", forceCollide<N>().radius((n) => radius(n) + 6))
      .on("tick", () => { if (!fitted && sim.alpha() < 0.12) { fitted = true; fit(); } draw(); });
    if (reduce) { sim.stop(); sim.tick(300); fitted = true; }
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas.parentElement!);

    const toWorld = (ev: { clientX: number; clientY: number }) => {
      const b = canvas.getBoundingClientRect();
      const { k, x, y } = state.current;
      return [(ev.clientX - b.left - w / 2 - x) / k, (ev.clientY - b.top - h / 2 - y) / k] as const;
    };
    const pick = (ev: { clientX: number; clientY: number }) => {
      const [px, py] = toWorld(ev);
      let best: N | null = null, bd = Infinity;
      for (const n of nodes) { const d = Math.hypot(n.x! - px, n.y! - py); if (d < radius(n) + 6 / state.current.k && d < bd) { best = n; bd = d; } }
      return best;
    };
    let drag: { sx: number; sy: number; ox: number; oy: number; node: N | null; moved: boolean } | null = null;
    const down = (ev: PointerEvent) => {
      canvas.setPointerCapture(ev.pointerId);
      const node = pick(ev);
      drag = { sx: ev.clientX, sy: ev.clientY, ox: state.current.x, oy: state.current.y, node, moved: false };
      if (node && !reduce) { sim.alphaTarget(0.2).restart(); node.fx = node.x; node.fy = node.y; }
    };
    const move = (ev: PointerEvent) => {
      if (drag) {
        if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) > 3) drag.moved = true;
        if (drag.node) { const [px, py] = toWorld(ev); drag.node.fx = px; drag.node.fy = py; if (reduce) { drag.node.x = px; drag.node.y = py; draw(); } }
        else { state.current.x = drag.ox + ev.clientX - drag.sx; state.current.y = drag.oy + ev.clientY - drag.sy; draw(); }
        return;
      }
      const n = pick(ev);
      if (n !== state.current.hover) { state.current.hover = n; setHover(n); canvas.style.cursor = n ? "pointer" : "grab"; draw(); }
    };
    const up = () => {
      if (!drag) return;
      if (drag.node) { drag.node.fx = null; drag.node.fy = null; sim.alphaTarget(0); }
      if (!drag.moved) onSelect(drag.node?.docId ?? null);
      drag = null;
    };
    const wheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const s = state.current;
      const k2 = Math.min(4, Math.max(0.3, s.k * Math.exp(-ev.deltaY * 0.0015)));
      const b = canvas.getBoundingClientRect();
      const mx = ev.clientX - b.left - w / 2, my = ev.clientY - b.top - h / 2;
      s.x = mx - ((mx - s.x) * k2) / s.k; s.y = my - ((my - s.y) * k2) / s.k; s.k = k2;
      draw();
    };
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => { sim.stop(); ro.disconnect(); canvas.removeEventListener("pointerdown", down); canvas.removeEventListener("pointermove", move); canvas.removeEventListener("pointerup", up); canvas.removeEventListener("wheel", wheel); };
  }, [graph, onSelect]);

  useEffect(() => drawRef.current(), [selected]);

  return (
    <div className="graph-canvas">
      <canvas ref={ref} role="img" aria-label={`خريطة تضم ${graph.nodes.length} مستندًا و${graph.edges.length} وصلة. القائمة المجاورة تعرض وصلات المستند المختار.`} />
      {hover && <div className="graph-tip" dir="auto">{hover.title}</div>}
      <ul className="visually-hidden">
        {graph.nodes.map((n) => <li key={n.docId}><button type="button" onClick={() => onSelect(n.docId)}>{n.title}</button></li>)}
      </ul>
    </div>
  );
}
