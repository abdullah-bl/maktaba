/* /sources — every declared source with its state, last run and next run. */
import { api } from "../lib/api";
import { ago, datasetsCount, every, nextRun, num, recordsCount, RUN_STATUS, SOURCE_ICON, SOURCE_KIND, errorText } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link } from "../lib/router";
import type { SourceSummary } from "../lib/types";
import { Button, Empty, ErrorNote, Icon, Placeholder, Status, toast } from "../components/ui";

export function SourceStatus({ s }: { s: Pick<SourceSummary, "status" | "enabled" | "lastError"> }) {
  if (s.status === "syncing") return <Status tone="busy">جارٍ المزامنة</Status>;
  if (s.status === "error") return <Status tone="error" title={s.lastError ?? undefined}>تعذّرت المزامنة</Status>;
  if (!s.enabled) return <Status tone="quiet">موقوف</Status>;
  return <Status tone="ok">جاهز</Status>;
}

export function SourcesPage() {
  useDocumentTitle("المصادر");
  const list = useAsync(() => api.sources.list(), [], { pollMs: 2000, keepPolling: (d) => d.some((s) => s.status === "syncing") });

  const sync = async (s: SourceSummary) => {
    try {
      await api.sources.sync(s.id);
      toast(`بدأت مزامنة «${s.name}».`);
      list.reload();
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>المصادر</h1>
          <p className="muted">من أين تأتي البيانات، ومتى تُزامَن.</p>
        </div>
        <Link to="/sources/new" className="btn btn-primary btn-md"><Icon name="plus" />أضف مصدرًا</Link>
      </header>
      {list.error && !list.data ? (
        <ErrorNote error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Placeholder lines={8} block />
      ) : list.data.length === 0 ? (
        <Empty title="لا مصادر بعد. أضف مجلدًا أو قاعدة بيانات أو واجهة API." action={<Link to="/sources/new" className="btn btn-primary btn-md"><Icon name="plus" />أضف مصدرًا</Link>} />
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">المصدر</th>
                <th scope="col">الحالة</th>
                <th scope="col">المحتوى</th>
                <th scope="col">آخر تشغيل</th>
                <th scope="col">الجدول</th>
                <th scope="col"><span className="visually-hidden">إجراءات</span></th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/sources/${s.id}`} className="row-title"><Icon name={SOURCE_ICON[s.kind]} size={16} /> {s.name}</Link>
                    <div className="muted small">{SOURCE_KIND[s.kind]}</div>
                  </td>
                  <td>
                    <SourceStatus s={s} />
                    {s.lastError && <div className="cell-error small" dir="auto" title={s.lastError}>{s.lastError}</div>}
                  </td>
                  <td className="nums">{datasetsCount(s.datasetCount)}<div className="muted small">{recordsCount(s.recordCount)}</div></td>
                  <td>
                    {s.lastRun ? (
                      <>
                        {RUN_STATUS[s.lastRun.status]} {ago(s.lastRun.startedAt)}
                        <div className="muted small">{num(s.lastRun.counts.added)} جديد · {num(s.lastRun.counts.updated)} معدّل{s.lastRun.counts.failed ? ` · ${num(s.lastRun.counts.failed)} تعذّر` : ""}</div>
                      </>
                    ) : (
                      <span className="muted">لم يُشغَّل</span>
                    )}
                  </td>
                  <td>
                    {s.schedule && s.enabled ? every(s.schedule.everyMinutes) : "يدوي"}
                    {s.nextRunAt && s.enabled && <div className="muted small">التالية {nextRun(s.nextRunAt)}</div>}
                  </td>
                  <td className="cell-actions">
                    {s.kind !== "upload" && (
                      <Button size="sm" variant="quiet" icon="refresh" disabled={s.status === "syncing"} onClick={() => void sync(s)}>زامن الآن</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
