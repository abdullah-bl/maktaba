/* /sources/new — add a source step by step: kind → config → test & preview → schedule → save. */
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { cell, datasetsCount, errorText, every, FIELD_TYPE, num, recordsCount, SOURCE_ICON, SOURCE_KIND, SOURCE_KIND_NOTE } from "../lib/format";
import { useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { Schedule, SourceConfig, SourceKind, TestResult } from "../lib/types";
import { Button, ErrorNote, Icon, Spinner, toast } from "../components/ui";
import { fieldCell } from "./Dataset";
import { ConfigForm, ConfigSummary, defaultDraft, draftToConfig, needsSecret, ScheduleField, validateDraft, type Draft } from "./sourceForm";

const KINDS: SourceKind[] = ["folder", "sqlite", "postgres", "rest_api", "url", "upload"];
const STEPS = ["النوع", "الإعداد", "الاختبار والمعاينة", "الجدول", "الحفظ"] as const;

const DEFAULT_NAME: Record<SourceKind, string> = {
  folder: "مجلد المستندات",
  upload: "ملفات مرفوعة",
  url: "صفحات ويب",
  rest_api: "واجهة API",
  sqlite: "قاعدة SQLite",
  postgres: "قاعدة PostgreSQL",
};

export function SourceNewPage() {
  useDocumentTitle("مصدر جديد");
  const { query } = useRoute();
  const preset = query.get("kind") as SourceKind | null;
  const [kind, setKind] = useState<SourceKind | null>(preset && KINDS.includes(preset) ? preset : null);
  const [step, setStep] = useState(kind ? 1 : 0);
  const [draft, setDraft] = useState<Draft>(() => defaultDraft(kind ?? "folder"));
  const [name, setName] = useState(kind ? DEFAULT_NAME[kind] : "");
  const [secretRef, setSecretRef] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<Schedule>({ everyMinutes: 60 });
  const [test, setTest] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const pick = (k: SourceKind) => {
    setKind(k);
    setDraft(defaultDraft(k));
    setName(DEFAULT_NAME[k]);
    setSecretRef(null);
    setTest(null);
    setSchedule(k === "upload" ? null : { everyMinutes: k === "folder" ? 60 : k === "rest_api" ? 15 : 30 });
    setStep(1);
  };

  // Editing the config invalidates an earlier test.
  useEffect(() => setTest(null), [draft, secretRef]);

  const config: SourceConfig | null = kind ? draftToConfig(kind, draft) : null;

  const runTest = async () => {
    if (!kind || !config) return;
    setTesting(true);
    setTestError(null);
    try {
      setTest(await api.sources.test({ kind, config, secretRef }));
    } catch (e) {
      setTestError(e);
    } finally {
      setTesting(false);
    }
  };

  const nextFromConfig = () => {
    if (!kind) return;
    const p = !name.trim() ? "اكتب اسمًا للمصدر." : validateDraft(kind, draft) ?? (needsSecret(kind) && !secretRef ? "اختر السر الذي يحوي رابط الاتصال." : null);
    setProblem(p);
    if (p) return;
    if (kind === "upload") return setStep(3);
    setStep(2);
    void runTest();
  };

  const save = async () => {
    if (!kind || !config) return;
    setSaving(true);
    try {
      const { id } = await api.sources.create({ name: name.trim(), kind, config, secretRef, schedule });
      toast(kind === "upload" ? "أُضيف المصدر." : "أُضيف المصدر، وبدأت أول مزامنة.");
      navigate(`/sources/${id}`, { replace: true });
    } catch (e) {
      toast(errorText(e));
      setSaving(false);
    }
  };

  return (
    <div className="page page-wizard">
      <Link to="/sources" className="back-link"><Icon name="back" size={16} />المصادر</Link>
      <header className="page-head">
        <div>
          <h1>أضف مصدرًا</h1>
          <p className="muted">المكتبة تقرأ المصدر ولا تكتب فيه. قواعد البيانات تُفتح للقراءة فقط.</p>
        </div>
      </header>

      <ol className="stepper" aria-label="خطوات الإضافة">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? "is-now" : i < step ? "is-done" : undefined} aria-current={i === step ? "step" : undefined}>
            <span className="stepper-n">{i < step ? <Icon name="check" size={14} /> : num(i + 1)}</span>
            <span className="stepper-label">{s}</span>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <section aria-label="نوع المصدر">
          <div className="kind-grid">
            {KINDS.map((k) => (
              <button key={k} type="button" className={`kind-card${kind === k ? " is-active" : ""}`} onClick={() => pick(k)}>
                <span className="kind-card-head"><Icon name={SOURCE_ICON[k]} /> <strong>{SOURCE_KIND[k]}</strong></span>
                <span className="muted small">{SOURCE_KIND_NOTE[k]}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {step === 1 && kind && (
        <WizardPanel
          title={`إعداد ${SOURCE_KIND[kind]}`}
          back={() => setStep(0)}
          backLabel="غيّر النوع"
          next={<Button variant="primary" onClick={nextFromConfig}>{kind === "upload" ? "التالي" : "اختبر الاتصال"}</Button>}
        >
          <label className="field">
            <span>اسم المصدر</span>
            <input value={name} onChange={(e) => setName(e.target.value)} dir="auto" maxLength={120} />
          </label>
          <ConfigForm kind={kind} draft={draft} onChange={setDraft} secretRef={secretRef} onSecret={setSecretRef} />
          {problem && <p className="form-error" role="alert">{problem}</p>}
        </WizardPanel>
      )}

      {step === 2 && kind && (
        <WizardPanel
          title="الاختبار والمعاينة"
          back={() => setStep(1)}
          backLabel="عدّل الإعداد"
          next={<Button variant="primary" disabled={!test?.ok} onClick={() => setStep(3)}>التالي</Button>}
        >
          {testing ? (
            <p className="testing" aria-live="polite"><Spinner /> أتصل بالمصدر وأقرأ عينة…</p>
          ) : testError ? (
            <ErrorNote error={testError} onRetry={() => void runTest()} />
          ) : test && !test.ok ? (
            <>
              <div className="notice notice-error" role="alert"><Icon name="alert" /><span dir="auto">{test.error ?? "تعذّر الاتصال بالمصدر."}</span></div>
              <div className="dialog-actions">
                <Button icon="refresh" onClick={() => void runTest()}>أعد الاختبار</Button>
              </div>
            </>
          ) : test ? (
            <TestPreview test={test} onRetest={() => void runTest()} />
          ) : null}
        </WizardPanel>
      )}

      {step === 3 && kind && (
        <WizardPanel
          title="متى تُزامَن البيانات؟"
          back={() => setStep(kind === "upload" ? 1 : 2)}
          next={<Button variant="primary" onClick={() => setStep(4)}>التالي</Button>}
        >
          <ScheduleField value={schedule} onChange={setSchedule} kind={kind} />
        </WizardPanel>
      )}

      {step === 4 && kind && config && (
        <WizardPanel
          title="راجع واحفظ"
          back={() => setStep(3)}
          next={<Button variant="primary" busy={saving} onClick={() => void save()} icon="check">احفظ المصدر{kind !== "upload" ? " وزامنه" : ""}</Button>}
        >
          <dl className="kv">
            <dt>الاسم</dt><dd>{name}</dd>
            <dt>النوع</dt><dd>{SOURCE_KIND[kind]}</dd>
            <dt>الإعداد</dt><dd><ConfigSummary kind={kind} config={config} /></dd>
            {secretRef && (<><dt>السر</dt><dd><bdi className="mono" dir="ltr">{secretRef}</bdi></dd></>)}
            <dt>الجدول</dt><dd>{schedule ? every(schedule.everyMinutes) : "يدوي فقط"}</dd>
            {test?.ok && (<><dt>مجموعات البيانات</dt><dd>{test.datasets.map((d) => d.name).join("، ")}</dd></>)}
          </dl>
          {kind !== "upload" && <p className="muted small">بعد الحفظ تبدأ أول مزامنة فورًا، وتتابع تقدّمها في صفحة المصدر.</p>}
        </WizardPanel>
      )}
    </div>
  );
}

function WizardPanel({ title, children, back, backLabel = "السابق", next }: { title: string; children: ReactNode; back: () => void; backLabel?: string; next: ReactNode }) {
  return (
    <section className="panel wizard-panel" aria-label={title}>
      <h2 className="panel-title">{title}</h2>
      <div className="form">{children}</div>
      <div className="wizard-actions">
        {next}
        <Button variant="quiet" icon="back" onClick={back}>{backLabel}</Button>
      </div>
    </section>
  );
}

function TestPreview({ test, onRetest }: { test: TestResult; onRetest: () => void }) {
  return (
    <div className="test-preview">
      <div className="notice notice-info" role="status">
        <Icon name="check" />
        <span>نجح الاتصال. {test.datasets.length === 1 ? "ستُنشأ منه مجموعة بيانات واحدة" : `ستُنشأ منه ${datasetsCount(test.datasets.length)}`}.</span>
        <Button size="sm" variant="quiet" icon="refresh" onClick={onRetest}>أعد الاختبار</Button>
      </div>
      {test.datasets.map((d) => {
        const cols = d.fields.slice(0, 8);
        return (
          <div key={d.key} className="preview-ds">
            <div className="section-head">
              <h3><Icon name="table" size={16} /> <bdi>{d.name}</bdi></h3>
              <span className="muted small">{d.estimatedCount !== null ? `نحو ${recordsCount(d.estimatedCount)}` : "العدد غير معروف قبل المزامنة"}</span>
            </div>
            <ul className="field-chips" aria-label="الحقول">
              {d.fields.map((f) => (
                <li key={f.name}><bdi className="mono" dir="ltr">{f.name}</bdi> <span className="muted">{FIELD_TYPE[f.type]}</span></li>
              ))}
            </ul>
            {d.sample.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table data-table-compact">
                  <thead><tr>{cols.map((f) => <th key={f.name} scope="col"><bdi dir="ltr">{f.name}</bdi></th>)}</tr></thead>
                  <tbody>
                    {d.sample.map((row, i) => (
                      <tr key={i}>{cols.map((f) => <td key={f.name} className="cell-clip" dir="auto" title={cell(row[f.name])}>{fieldCell(f, row[f.name])}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted small">لا صفوف في العينة.</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

