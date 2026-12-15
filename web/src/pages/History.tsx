/* /history — everything you did, grouped by day, each item resumable (UI_SPEC §6.9). */
import { useState } from "react";
import { api } from "../lib/api";
import { dayGroup, time } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link } from "../lib/router";
import type { HistoryItem } from "../lib/types";
import { Button, Chip, Confirm, Empty, ErrorNote, Icon, Placeholder } from "../components/ui";

const KIND: Record<HistoryItem["kind"], [string, string]> = {
  search: ["بحث", "search"], conversation: ["محادثة", "chat"], report: ["تقرير", "report"], document: ["مستند", "doc"],
};

const hrefOf = (r: HistoryItem["resume"]) =>
  r.type === "search" ? `/search?q=${encodeURIComponent(r.query)}` : r.type === "conversation" ? `/ask/${r.id}` : r.type === "report" ? `/reports/${r.id}` : `/doc/${r.id}`;

export function HistoryPage() {
  useDocumentTitle("السجل");
  const [kind, setKind] = useState<HistoryItem["kind"] | null>(null);
  const [confirm, setConfirm] = useState(false);
  const list = useAsync(() => api.history.recent(120), []);
  const items = (list.data?.items ?? []).filter((i) => !kind || i.kind === kind);
  const groups: [string, HistoryItem[]][] = [];
  for (const it of items) {
    const g = dayGroup(it.at);
    const last = groups[groups.length - 1];
    if (last && last[0] === g) last[1].push(it); else groups.push([g, [it]]);
  }

  return (
    <div className="page page-history">
      <header className="page-head">
        <h1>السجل</h1>
        {!!list.data?.items.length && <Button variant="quiet" icon="trash" onClick={() => setConfirm(true)}>امسح السجل</Button>}
      </header>
      <div className="chip-row" role="group" aria-label="النوع">
        <Chip active={!kind} onClick={() => setKind(null)}>الكل</Chip>
        {(Object.keys(KIND) as HistoryItem["kind"][]).map((k) => <Chip key={k} active={kind === k} onClick={() => setKind(k)}>{KIND[k][0]}</Chip>)}
      </div>
      {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : list.loading && !list.data ? <Placeholder lines={8} /> : !items.length ? (
        <Empty title={kind ? "لا شيء من هذا النوع في السجل." : "السجل فارغ. يظهر هنا ما تبحث عنه وتقرؤه وتسأله."} />
      ) : (
        groups.map(([g, xs]) => (
          <section key={g} className="history-group">
            <h2>{g}</h2>
            <ul className="history-list">
              {xs.map((it, i) => (
                <li key={i}>
                  <Link to={hrefOf(it.resume)} className="history-row">
                    <span className="history-kind"><Icon name={KIND[it.kind][1]} size={16} /> {KIND[it.kind][0]}</span>
                    <span className="history-title" dir="auto">{it.title}</span>
                    {it.subtitle && <span className="muted small" dir="auto">{it.subtitle}</span>}
                    <span className="muted small history-time">{time(it.at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      <Confirm open={confirm} onClose={() => setConfirm(false)} title="مسح السجل" body="يُمسح سجل البحث والقراءة. المحادثات والتقارير نفسها لا تُحذف." action="امسح" onConfirm={() => void api.history.clear().then(list.reload)} />
    </div>
  );
}
