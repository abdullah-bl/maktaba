/* / — the entrance: one big search field, recent searches, latest documents, collections. */
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { docsCount } from "../lib/format";
import { Link, navigate } from "../lib/router";
import { DocCard } from "../components/DocCard";
import { DropZone, QuickAdd, UploadList, useUploadsVersion } from "../components/AddDocuments";
import { Empty, ErrorNote, Icon, Placeholder } from "../components/ui";

export function Home() {
  useDocumentTitle("");
  const [q, setQ] = useState("");
  const recent = useAsync(() => api.search.recent(6), []);
  const uploadsVersion = useUploadsVersion();
  const latest = useAsync(() => api.documents.list({ limit: 6 }), [uploadsVersion], { pollMs: 3000, keepPolling: (d) => d.items.some((x) => x.status !== "ready" && x.status !== "error") });
  const cols = useAsync(() => api.collections.list(), []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`);
  };

  const emptyLibrary = latest.data && latest.data.items.length === 0;

  return (
    <DropZone className="page page-home">
      <form className="home-search" onSubmit={submit} role="search">
        <Icon name="search" size={26} />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث في المكتبة" aria-label="ابحث في المكتبة" autoFocus dir="auto" />
        <kbd dir="ltr" aria-hidden="true">⌘K</kbd>
      </form>

      {recent.data && recent.data.items.length > 0 && (
        <div className="chip-row" aria-label="عمليات بحث سابقة">
          {recent.data.items.map((r) => (
            <Link key={r.query} to={`/search?q=${encodeURIComponent(r.query)}`} className="chip">
              <Icon name="history" size={14} /> <bdi>{r.query}</bdi>
            </Link>
          ))}
        </div>
      )}

      {latest.error ? (
        <ErrorNote error={latest.error} onRetry={latest.reload} />
      ) : emptyLibrary ? (
        <section className="onboarding">
          <Empty title="المكتبة فارغة. أضف أول مستند أو اربط مجلدًا يراقبه التطبيق." action={<QuickAdd />}>
            <p className="drop-hint">أو اسحب الملفات إلى هنا.</p>
            <Link to="/settings?tab=folders" className="link-btn">ربط مجلد مراقَب</Link>
          </Empty>
        </section>
      ) : (
        <>
          <section className="home-section">
            <header className="section-head">
              <h2>أضيف حديثًا</h2>
              <Link to="/library" className="link-btn">كل المستندات</Link>
            </header>
            {latest.loading && !latest.data ? (
              <Placeholder lines={4} />
            ) : (
              <div className="grid-compact">
                {latest.data?.items.map((d) => <DocCard key={d.id} doc={d} compact />)}
              </div>
            )}
          </section>
          {cols.data && cols.data.items.length > 0 && (
            <section className="home-section">
              <header className="section-head"><h2>المجموعات</h2></header>
              <div className="collection-tiles">
                {cols.data.items.map((c) => (
                  <Link key={c.id} to={`/library?collection=${c.id}`} className="collection-tile">
                    <strong>{c.name}</strong>
                    <span className="muted">{docsCount(c.docCount)}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </>
      )}
      <UploadList />
    </DropZone>
  );
}
