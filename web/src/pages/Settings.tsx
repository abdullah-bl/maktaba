/* /settings — embedding models, rerank, thresholds, local LLM model (CONTRACT §3 settings). */
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { errorText } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import type { Settings } from "../lib/types";
import { Button, ErrorNote, Notice, Placeholder, Status, toast } from "../components/ui";

const KNOWN_MODELS: Record<string, string> = {
  embeddinggemma: "EmbeddingGemma — 768 بُعدًا، متوازن ومتعدد اللغات",
  "bge-m3": "BGE-M3 — 1024 بُعدًا، قوي في العربية والنصوص الطويلة",
  "qwen3-embedding-4b": "Qwen3 Embedding 4B — 2560 بُعدًا، الأدق والأبطأ",
  "multilingual-e5-small": "E5 Small — 384 بُعدًا، خفيف وسريع",
};

export function SettingsPage() {
  useDocumentTitle("الإعدادات");
  const s = useAsync(() => api.settings.get(), []);
  const status = useAsync(() => api.system.status(), []);

  const save = async (patch: Partial<Settings>) => {
    try {
      await api.settings.set(patch);
      s.reload();
      toast("حُفظت الإعدادات.");
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="page page-settings">
      <header className="page-head">
        <div>
          <h1>الإعدادات</h1>
          <p className="muted">تُطبَّق على المخزن كله. تغيير النماذج يعيد المعالجة في الخلفية.</p>
        </div>
      </header>
      {s.error ? (
        <ErrorNote error={s.error} onRetry={s.reload} />
      ) : !s.data ? (
        <Placeholder lines={8} block />
      ) : (
        <div className="settings-body">
          <Models s={s.data} available={status.data?.worker.models ?? []} workerOk={status.data?.worker.ok ?? null} save={save} />
          <Thresholds s={s.data} save={save} />
          <Llm s={s.data} status={status.data?.llm ?? null} save={save} />
        </div>
      )}
    </div>
  );
}

function Row({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-label"><strong>{title}</strong>{note && <p className="muted small">{note}</p>}</div>
      <div className="set-control">{children}</div>
    </div>
  );
}

function Models({ s, available, workerOk, save }: { s: Settings; available: string[]; workerOk: boolean | null; save: (p: Partial<Settings>) => Promise<void> }) {
  const ids = Array.from(new Set([...Object.keys(KNOWN_MODELS), ...available, ...s.embeddingModels]));
  const toggle = (id: string) => {
    const next = s.embeddingModels.includes(id) ? s.embeddingModels.filter((m) => m !== id) : [...s.embeddingModels, id];
    if (!next.length) return toast("أبقِ نموذج تضمين واحدًا على الأقل.");
    void save({ embeddingModels: next });
  };
  return (
    <section className="panel">
      <h2 className="panel-title">نماذج التضمين</h2>
      <p className="muted small">يُضمَّن كل سجل بكل نموذج مفعّل، ويبحث كل نموذج بالتوازي ثم تُدمج النتائج. تفعيل نموذج جديد يعيد تضمين المجموعات المضمّنة في الخلفية.</p>
      {workerOk === false && <Notice tone="warn">خدمة النماذج متوقفة الآن: لا تضمين جديد، والبحث نصي فقط حتى تعود.</Notice>}
      <ul className="model-list">
        {ids.map((id) => (
          <li key={id}>
            <label className="check-row">
              <input type="checkbox" checked={s.embeddingModels.includes(id)} onChange={() => toggle(id)} />
              <span>
                <bdi className="mono" dir="ltr">{id}</bdi>
                <span className="muted small"> — {KNOWN_MODELS[id] ?? "نموذج يعرضه العامل"}</span>
                {available.length > 0 && !available.includes(id) && <span className="tone-busy small"> · غير محمّل في العامل</span>}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <Row title="إعادة الترتيب الدقيق" note="نموذج إعادة ترتيب يقرأ كل مقطع مع الاستعلام ويعيد ترتيب نتائج البحث. أدق وأبطأ قليلًا.">
        <label className="toggle"><input type="checkbox" checked={s.rerank} onChange={(e) => void save({ rerank: e.target.checked })} /><span>{s.rerank ? "مفعّل" : "متوقف"}</span></label>
      </Row>
    </section>
  );
}

function Thresholds({ s, save }: { s: Settings; save: (p: Partial<Settings>) => Promise<void> }) {
  return (
    <section className="panel">
      <h2 className="panel-title">الحدود</h2>
      <Range
        title="حد الربط الدلالي"
        note="أدنى تشابه لربط سجلين من مجموعتين مختلفتين. أعلى = روابط أقل وأدق."
        value={s.semanticLinkThreshold}
        onCommit={(v) => void save({ semanticLinkThreshold: v })}
      />
      <Range
        title="حد اقتراح التصنيف"
        note="أدنى تشابه بين السجل ووصف التصنيف ليُقترح عليه. أعلى = اقتراحات أقل وأدق."
        value={s.labelThreshold}
        onCommit={(v) => void save({ labelThreshold: v })}
      />
    </section>
  );
}

function Range({ title, note, value, onCommit }: { title: string; note: string; value: number; onCommit: (v: number) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => v !== value && onCommit(v);
  return (
    <Row title={title} note={note}>
      <div className="range-row">
        <input type="range" min={0.3} max={0.95} step={0.01} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} aria-label={title} />
        <output dir="ltr">{v.toFixed(2)}</output>
      </div>
    </Row>
  );
}

function Llm({ s, status, save }: { s: Settings; status: { ok: boolean; model: string | null; error: string | null } | null; save: (p: Partial<Settings>) => Promise<void> }) {
  const [model, setModel] = useState(s.llmModel ?? "");
  useEffect(() => setModel(s.llmModel ?? ""), [s.llmModel]);
  return (
    <section className="panel">
      <h2 className="panel-title">نموذج اللغة المحلي</h2>
      <p className="muted small">اختياري. يُستخدم فقط لاقتراح شجرة تصنيف من عينات مجموعة. البحث والتصنيف التلقائي والروابط تعمل بدونه.</p>
      <Row title="الحالة">
        {!status ? <Status tone="quiet">…</Status> : status.ok ? <Status tone="ok"><bdi dir="ltr">{status.model}</bdi></Status> : <Status tone="quiet" title={status.error ?? undefined}>غير متاح</Status>}
      </Row>
      {status?.error && <p className="muted small" dir="auto">{status.error}</p>}
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save({ llmModel: model.trim() || null });
        }}
      >
        <input value={model} onChange={(e) => setModel(e.target.value)} dir="ltr" className="mono-input" placeholder="qwen3-8b" aria-label="اسم النموذج" />
        <Button type="submit" variant="primary">احفظ</Button>
        {s.llmModel && <Button variant="quiet" onClick={() => void save({ llmModel: null })}>أوقفه</Button>}
      </form>
    </section>
  );
}
