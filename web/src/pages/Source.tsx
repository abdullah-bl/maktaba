/* /sources/:id — one source: sync now / cancel, live runs with log, datasets, config edit, uploads. */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import {
  ago,
  dateTime,
  duration,
  errorText,
  every,
  nextRun,
  num,
  pct,
  recordsCount,
  RUN_STATUS,
  RUN_TRIGGER,
  SOURCE_ICON,
  SOURCE_KIND,
  time,
} from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { DatasetSummary, Schedule, SourceDetail, SyncRun } from "../lib/types";
import { Button, Confirm, Empty, ErrorNote, Icon, IconButton, Meter, Notice, Placeholder, Status, Tabs, toast } from "../components/ui";
import { SourceStatus } from "./Sources";
import { ConfigForm, ConfigSummary, configToDraft, draftToConfig, needsSecret, ScheduleField, validateDraft, type Draft } from "./sourceForm";

const TABS = [["datasets", "مجموعات البيانات"], ["runs", "التشغيلات"], ["config", "الإعداد"]] as const;
type Tab = (typeof TABS)[number][0];

export function SourcePage({ id }: { id: string }) {
  const { query } = useRoute();
  const runParam = query.get("run");
  const tab = (TABS.find(([k]) => k === query.get("tab"))?.[0] ?? (runParam ? "runs" : "datasets")) as Tab;
  const src = useAsync(() => api.sources.get(id), [id], { pollMs: 1500, keepPolling: (s) => s.status === "syncing" || s.datasets.some((d) => d.pendingCount > 0) });
  const runs = useAsync(() => api.sources.runs(id, 30), [id, src.data?.status, src.data?.lastSyncAt]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  useDocumentTitle(src.data?.name ?? "مصدر");
  // The run being watched stays on screen after it finishes, until dismissed.
  const liveId = runs.data?.find((r) => r.status === "running")?.id ?? null;
  const [watch, setWatch] = useState<string | null>(null);
  useEffect(() => {
    if (liveId) setWatch(liveId);
  }, [liveId]);
  const afterRun = useCallback(() => {
    src.reload();
    runs.reload();
  }, [src.reload, runs.reload]);

  const setTab = (t: Tab) => navigate(`/sources/${id}?tab=${t}`, { replace: true });

  if (src.error && !src.data)
    return (
      <div className="page">
        <Link to="/sources" className="back-link"><Icon name="back" size={16} />المصادر</Link>
        <ErrorNote error={src.error} onRetry={src.reload} />
      </div>
    );
  if (!src.data)
    return (
      <div className="page" aria-busy="true">
        <Placeholder lines={2} />
        <Placeholder lines={8} block />
      </div>
    );
  const s = src.data;
  const running = s.status === "syncing";

  const sync = async () => {
    setBusy(true);
    try {
      await api.sources.sync(s.id);
      src.reload();
      runs.reload();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    try {
      await api.sources.cancel(s.id);
      toast("أُلغيت المزامنة.");
      src.reload();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const remove = async () => {
    try {
      await api.sources.remove(s.id);
      toast(`حُذف المصدر «${s.name}».`);
      navigate("/sources", { replace: true });
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="page">
      <Link to="/sources" className="back-link"><Icon name="back" size={16} />المصادر</Link>
      <header className="page-head">
        <div>
          <h1 className="title-with-icon"><Icon name={SOURCE_ICON[s.kind]} size={26} /> {s.name}</h1>
          <p className="muted meta-wrap">
            <SourceStatus s={s} /> {SOURCE_KIND[s.kind]} · آخر مزامنة {ago(s.lastSyncAt)} · {s.schedule && s.enabled ? every(s.schedule.everyMinutes) : "يدوي"}
            {s.nextRunAt && s.enabled && !running ? ` · التالية ${nextRun(s.nextRunAt)}` : ""}
          </p>
        </div>
        <div className="head-actions">
          {s.kind !== "upload" &&
            (running ? (
              <Button variant="secondary" icon="stop" onClick={() => void cancel()}>ألغِ المزامنة</Button>
            ) : (
              <Button variant="primary" icon="refresh" busy={busy} onClick={() => void sync()}>زامن الآن</Button>
            ))}
          <Button variant="quiet" icon="trash" onClick={() => setConfirm(true)}>احذف</Button>
        </div>
      </header>

      {s.lastError && !running && (
        <div className="notice notice-error" role="alert"><Icon name="alert" /><span dir="auto">{s.lastError}</span></div>
      )}
      {!s.enabled && <Notice tone="warn">المصدر موقوف: لا يُزامَن على جدوله. فعّله من «الإعداد».</Notice>}

      {watch && <LiveRun key={watch} runId={watch} onDone={afterRun} onClose={() => setWatch(null)} />}

      {s.kind === "upload" && <UploadPanel source={s} onAdded={src.reload} />}

      <Tabs tabs={TABS} value={tab} onChange={setTab} label="أقسام المصدر" />
      <div role="tabpanel">
        {tab === "datasets" && <DatasetList datasets={s.datasets} />}
        {tab === "runs" && (runs.error ? <ErrorNote error={runs.error} onRetry={runs.reload} /> : !runs.data ? <Placeholder lines={6} /> : <RunList runs={runs.data} open={runParam} />)}
        {tab === "config" && <ConfigEdit source={s} onSaved={src.reload} />}
      </div>

      <Confirm
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`حذف «${s.name}»؟`}
        body={`يُحذف المصدر مع ${s.datasets.length === 1 ? "مجموعة بياناته" : "مجموعات بياناته"} و${recordsCount(s.recordCount)} وتصنيفاتها وروابطها وسجل تشغيلاته. لا يُمَسّ المصدر الأصلي. لا يمكن التراجع.`}
        action="احذف المصدر"
        onConfirm={() => void remove()}
      />
    </div>
  );
}

/* --------------------------------------------------------------- live run */

function LiveRun({ runId, onDone, onClose }: { runId: string; onDone: () => void; onClose: () => void }) {
  const run = useAsync(() => api.sources.run(runId), [runId], { pollMs: 900, keepPolling: (r) => r.status === "running" });
  const doneRef = useRef(false);
  const logRef = useRef<HTMLOListElement>(null);
  const r = run.data;
  useEffect(() => {
    if (r && r.status !== "running" && !doneRef.current) {
      doneRef.current = true;
      onDone();
    }
  }, [r, onDone]);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [r?.log.length]);
  if (!r) return null;
  return (
    <section className={`panel live-run is-${r.status}`} aria-live="polite" aria-label="المزامنة الجارية">
      <div className="section-head">
        <h2>{r.status === "running" ? <><span className="pulse-dot tone-busy" aria-hidden="true" /> مزامنة جارية</> : `المزامنة ${RUN_STATUS[r.status]}`}</h2>
        <span className="muted small">
          بدأت {time(r.startedAt)} · {RUN_TRIGGER[r.trigger]}
          {r.finishedAt ? ` · ${duration(r.finishedAt - r.startedAt)}` : ""}
        </span>
        {r.status !== "running" && <IconButton icon="x" label="أغلق" onClick={onClose} />}
      </div>
      {r.error && <p className="health-error" dir="auto">{r.error}</p>}
      <RunCounts run={r} />
      <ol className="run-log" ref={logRef}>
        {r.log.map((l, i) => <li key={i} dir={ARABIC.test(l) ? "rtl" : "ltr"}><LogLine text={l} /></li>)}
      </ol>
    </section>
  );
}

/** Paths, URLs and file names inside a log line are set as LTR runs, so slashes stay put. */
const LTR_TOKEN = /((?:https?:\/\/|\/)[^\s،]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+|[A-Za-z_][\w.]*=[^\s،]*)/g;
const ARABIC = /[\u0600-\u06FF]/;
function LogLine({ text }: { text: string }) {
  const parts = text.split(LTR_TOKEN);
  return <>{parts.map((p, i) => (i % 2 ? <bdi key={i} dir="ltr" className="log-token">{p}</bdi> : p))}</>;
}

function RunCounts({ run }: { run: SyncRun }) {
  const c = run.counts;
  const items: [string, number, string?][] = [
    ["قُرئ", c.seen],
    ["جديد", c.added],
    ["معدّل", c.updated],
    ["دون تغيير", c.unchanged],
    ["أُزيل", c.removed],
    ["تعذّر", c.failed, c.failed ? "error" : undefined],
  ];
  return (
    <dl className="run-counts">
      {items.map(([l, v, tone]) => (
        <div key={l}><dt>{l}</dt><dd className={tone ? `tone-${tone}` : undefined}>{num(v)}</dd></div>
      ))}
    </dl>
  );
}

function RunList({ runs, open }: { runs: SyncRun[]; open: string | null }) {
  if (!runs.length) return <Empty title="لم تُشغَّل مزامنة بعد." />;
  return (
    <ul className="run-list">
      {runs.map((r) => (
        <li key={r.id}>
          <details open={r.id === open || undefined}>
            <summary>
              <span className={`run-dot run-${r.status}`} aria-hidden="true" />
              <strong>{RUN_STATUS[r.status]}</strong>
              <span className="muted">{dateTime(r.startedAt)}</span>
              <span className="muted small">{RUN_TRIGGER[r.trigger]}{r.finishedAt ? ` · ${duration(r.finishedAt - r.startedAt)}` : ""}</span>
              <span className="grow" />
              <span className="small nums">{num(r.counts.added)} جديد · {num(r.counts.updated)} معدّل{r.counts.failed ? ` · ${num(r.counts.failed)} تعذّر` : ""}</span>
            </summary>
            <div className="run-body">
              {r.error && <p className="health-error" dir="auto">{r.error}</p>}
              <RunCounts run={r} />
              <ol className="run-log">{r.log.map((l, i) => <li key={i} dir={ARABIC.test(l) ? "rtl" : "ltr"}><LogLine text={l} /></li>)}</ol>
            </div>
          </details>
        </li>
      ))}
    </ul>
  );
}

/* --------------------------------------------------------------- datasets */

function DatasetList({ datasets }: { datasets: DatasetSummary[] }) {
  if (!datasets.length) return <Empty title="لا مجموعات بيانات بعد. تظهر بعد أول مزامنة." />;
  return (
    <ul className="ds-list">
      {datasets.map((d) => {
        const share = d.recordCount ? d.embeddedCount / d.recordCount : 0;
        return (
          <li key={d.id}>
            <Link to={`/datasets/${d.id}`} className="ds-row">
              <Icon name={d.kind === "documents" ? "doc" : "table"} />
              <span className="ds-main">
                <strong><bdi>{d.name}</bdi></strong>
                {d.description && <span className="muted small">{d.description}</span>}
              </span>
              <span className="ds-stats small">
                <span>{recordsCount(d.recordCount)}</span>
                {d.embed ? (
                  <span className="ds-meter"><Meter value={share} label={`مضمّن ${pct(share)}`} /> {pct(share)} مضمّن</span>
                ) : (
                  <span className="muted">بلا تضمين</span>
                )}
                {d.pendingCount > 0 && <Status tone="busy">{num(d.pendingCount)} في الانتظار</Status>}
                {d.errorCount > 0 && <Status tone="error">{num(d.errorCount)} تعذّر</Status>}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/* ----------------------------------------------------------------- config */

function ConfigEdit({ source, onSaved }: { source: SourceDetail; onSaved: () => void }) {
  const [name, setName] = useState(source.name);
  const [draft, setDraft] = useState<Draft>(() => configToDraft(source.kind, source.config));
  const [secretRef, setSecretRef] = useState<string | null>(source.secretRef);
  const [schedule, setSchedule] = useState<Schedule>(source.schedule);
  const [enabled, setEnabled] = useState(source.enabled);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const check = () => {
    const p = !name.trim() ? "اكتب اسمًا للمصدر." : validateDraft(source.kind, draft) ?? (needsSecret(source.kind) && !secretRef ? "اختر السر الذي يحوي رابط الاتصال." : null);
    setProblem(p);
    return !p;
  };
  const test = async () => {
    if (!check()) return;
    setTesting(true);
    setTestMsg(null);
    try {
      const r = await api.sources.test({ kind: source.kind, config: draftToConfig(source.kind, draft), secretRef });
      setTestMsg(r.ok ? { ok: true, text: `نجح الاتصال: ${r.datasets.map((d) => d.name).join("، ")}.` } : { ok: false, text: r.error ?? "تعذّر الاتصال." });
    } catch (e) {
      setTestMsg({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };
  const save = async () => {
    if (!check()) return;
    setSaving(true);
    try {
      await api.sources.update({ id: source.id, name: name.trim(), config: draftToConfig(source.kind, draft), secretRef, schedule, enabled });
      toast("حُفظ الإعداد. يُطبَّق في المزامنة القادمة.");
      onSaved();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="panel config-edit">
      <div className="form">
        <label className="field">
          <span>اسم المصدر</span>
          <input value={name} onChange={(e) => setName(e.target.value)} dir="auto" />
        </label>
        <label className="check-row">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span><strong>مفعّل</strong><span className="muted small"> — يُزامَن على جدوله ويظهر للوكلاء.</span></span>
        </label>
        <ConfigForm kind={source.kind} draft={draft} onChange={setDraft} secretRef={secretRef} onSecret={setSecretRef} />
        <fieldset className="subform">
          <legend>الجدول</legend>
          <ScheduleField value={schedule} onChange={setSchedule} kind={source.kind} />
        </fieldset>
        <p className="muted small">الإعداد الحالي: <ConfigSummary kind={source.kind} config={source.config} /></p>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        {testMsg && <div className={`notice ${testMsg.ok ? "notice-info" : "notice-error"}`} role="status"><Icon name={testMsg.ok ? "check" : "alert"} /><span dir="auto">{testMsg.text}</span></div>}
      </div>
      <div className="wizard-actions">
        <Button variant="primary" busy={saving} onClick={() => void save()}>احفظ الإعداد</Button>
        {source.kind !== "upload" && <Button busy={testing} icon="refresh" onClick={() => void test()}>اختبر الاتصال</Button>}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------- upload */

function UploadPanel({ source, onAdded }: { source: SourceDetail; onAdded: () => void }) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    let ok = 0;
    for (const f of Array.from(files)) {
      try {
        await api.files.upload(source.id, f);
        ok++;
      } catch (e) {
        toast(`${f.name}: ${errorText(e)}`);
      }
    }
    setBusy(false);
    if (ok) toast(ok === 1 ? "أُضيف الملف، وتجري معالجته." : `أُضيفت ${num(ok)} ملفات، وتجري معالجتها.`);
    if (fileRef.current) fileRef.current.value = "";
    onAdded();
  };
  const addText = async () => {
    if (!title.trim() || !text.trim()) return toast("اكتب عنوانًا ونصًا للملاحظة.");
    setBusy(true);
    try {
      await api.files.addText({ sourceId: source.id, title: title.trim(), text });
      setTitle("");
      setText("");
      toast("أُضيفت الملاحظة.");
      onAdded();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel upload-panel">
      <h2 className="panel-title">أضف إلى هذا المصدر</h2>
      <div className="upload-grid">
        <div className="form">
          <p className="muted small">الملفات (PDF، Word، صور، وغيرها) تُحلَّل وتُفهرس في مجموعة «الملفات».</p>
          <input ref={fileRef} type="file" multiple onChange={(e) => void upload(e.target.files)} className="visually-hidden" id="upload-input" />
          <label htmlFor="upload-input" className="btn btn-secondary btn-md upload-btn" aria-disabled={busy}><Icon name="upload" />اختر ملفات</label>
        </div>
        <div className="form">
          <label className="field"><span>عنوان الملاحظة</span><input value={title} onChange={(e) => setTitle(e.target.value)} dir="auto" /></label>
          <label className="field"><span>النص</span><textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} dir="auto" /></label>
          <div><Button busy={busy} icon="note" onClick={() => void addText()}>أضف الملاحظة</Button></div>
        </div>
      </div>
    </section>
  );
}
