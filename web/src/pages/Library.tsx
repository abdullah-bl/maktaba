/* /library — everything in the library as cards (UI_SPEC §6.4). */
import { useMemo, useState } from "react";
import { api } from "../lib/api";
import { docsCount, isProcessing } from "../lib/format";
import { useAsync, useDebounced, useDocumentTitle } from "../lib/hooks";
import { navigate, useRoute } from "../lib/router";
import { AddMenu, DropZone, QuickAdd, UploadList, useUploadsVersion } from "../components/AddDocuments";
import { DocCard } from "../components/DocCard";
import { Chip, Empty, ErrorNote, Placeholder } from "../components/ui";

type StatusFilter = "all" | "ready" | "processing" | "error";
type Sort = "new" | "name" | "links";

export function LibraryPage() {
  useDocumentTitle("المكتبة");
  const { query } = useRoute();
  const collection = query.get("collection");
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<Sort>("new");
  const dq = useDebounced(filter.trim(), 200);

  const cols = useAsync(() => api.collections.list(), []);
  const uploadsVersion = useUploadsVersion();
  const list = useAsync(
    () => api.documents.list({ collectionId: collection, q: dq || undefined, limit: 200 }),
    [collection, dq, uploadsVersion],
    { pollMs: 2500, keepPolling: (d) => d.items.some((x) => isProcessing(x.status)) },
  );

  const items = useMemo(() => {
    let xs = list.data?.items ?? [];
    if (status === "ready") xs = xs.filter((d) => d.status === "ready");
    if (status === "processing") xs = xs.filter((d) => isProcessing(d.status));
    if (status === "error") xs = xs.filter((d) => d.status === "error");
    xs = [...xs];
    if (sort === "name") xs.sort((a, b) => a.title.localeCompare(b.title, "ar"));
    if (sort === "links") xs.sort((a, b) => b.linkCount - a.linkCount);
    return xs;
  }, [list.data, status, sort]);

  const setCollection = (id: string | null) => navigate(id ? `/library?collection=${id}` : "/library");
  const total = list.data?.items.length ?? 0;

  return (
    <DropZone className="page page-library">
      <header className="page-head">
        <div>
          <h1>المكتبة</h1>
          {list.data && <p className="muted">{docsCount(total)}</p>}
        </div>
        <AddMenu />
      </header>

      <div className="toolbar">
        <input className="filter-input" type="search" placeholder="صفِّ بالعنوان أو الكلمات المفتاحية" aria-label="تصفية المستندات" value={filter} onChange={(e) => setFilter(e.target.value)} dir="auto" />
        <div className="chip-row" role="group" aria-label="الحالة">
          {([["all", "الكل"], ["ready", "جاهز"], ["processing", "قيد المعالجة"], ["error", "تعذّر"]] as const).map(([k, l]) => (
            <Chip key={k} active={status === k} onClick={() => setStatus(k)}>{l}</Chip>
          ))}
        </div>
        <select aria-label="الترتيب" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="new">الأحدث</option>
          <option value="name">الاسم</option>
          <option value="links">عدد الوصلات</option>
        </select>
      </div>
      {cols.data && cols.data.items.length > 0 && (
        <div className="chip-row collections-row" role="group" aria-label="المجموعة">
          <Chip active={!collection} onClick={() => setCollection(null)}>كل المجموعات</Chip>
          {cols.data.items.map((c) => (
            <Chip key={c.id} active={collection === c.id} onClick={() => setCollection(c.id)}>{c.name}</Chip>
          ))}
        </div>
      )}

      {list.error ? (
        <ErrorNote error={list.error} onRetry={list.reload} />
      ) : list.loading && !list.data ? (
        <div className="grid-cards">{Array.from({ length: 8 }, (_, i) => <div key={i} className="doc-card is-placeholder"><Placeholder lines={4} /></div>)}</div>
      ) : total === 0 && !dq && !collection ? (
        <Empty title="المكتبة فارغة. أضف أول مستند أو اربط مجلدًا يراقبه التطبيق." action={<QuickAdd />} />
      ) : items.length === 0 ? (
        <Empty title="لا مستندات تطابق هذه التصفية." action={<Chip onClick={() => { setFilter(""); setStatus("all"); setCollection(null); }}>أزل التصفية</Chip>} />
      ) : (
        <div className="grid-cards">{items.map((d) => <DocCard key={d.id} doc={d} />)}</div>
      )}
      <UploadList />
    </DropZone>
  );
}
