/* /settings — models, language model, watched folders, collections, status (UI_SPEC §6.10). */
import { useEffect, useState, type ReactNode } from "react";
import { api, mcp } from "../lib/api";
import { ago, docsCount, errorText, modelsCount, num } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { navigate, useRoute } from "../lib/router";
import type { Provider, Settings } from "../lib/types";
import { useUser } from "../components/Shell";
import { Button, Confirm, Empty, ErrorNote, IconButton, Notice, Placeholder, toast } from "../components/ui";

const EMBED_MODELS: { id: string; label: string; note: string }[] = [
  { id: "embeddinggemma", label: "EmbeddingGemma", note: "768 بُعدًا · متوازن ومتعدد اللغات" },
  { id: "bge-m3", label: "BGE-M3", note: "1024 بُعدًا · قوي في العربية والنصوص الطويلة" },
  { id: "qwen3-embedding-4b", label: "Qwen3 Embedding 4B", note: "2560 بُعدًا · الأدق والأبطأ" },
  { id: "multilingual-e5-small", label: "E5 Small", note: "384 بُعدًا · خفيف وسريع" },
];

const TABS = [["models", "البحث والنماذج"], ["llm", "نموذج اللغة"], ["folders", "المجلدات المراقبة"], ["collections", "المجموعات"], ["agents", "الوكلاء (MCP)"], ["system", "الحالة"]] as const;
type Tab = (typeof TABS)[number][0];

export function SettingsPage() {
  useDocumentTitle("الإعدادات");
  const { query } = useRoute();
  const tab = (TABS.find(([k]) => k === query.get("tab"))?.[0] ?? "models") as Tab;
  const user = useUser();
  const owner = user.role === "owner";
  const s = useAsync(() => api.settings.get(), []);

  const save = async (patch: Partial<Settings>) => {
    try {
      await api.settings.update(patch);
      s.reload();
      toast("حُفظت الإعدادات.");
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="page page-settings">
      <header className="page-head"><h1>الإعدادات</h1></header>
      <div className="tabs" role="tablist" aria-label="أقسام الإعدادات">
        {TABS.map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab${tab === k ? " is-active" : ""}`} onClick={() => navigate(`/settings?tab=${k}`, { replace: true })}>{l}</button>
        ))}
      </div>
      {!owner && tab !== "system" && tab !== "collections" && <Notice>يغيّر مالك المكتبة هذه الإعدادات. تعرضها هنا للاطلاع.</Notice>}
      {s.error ? <ErrorNote error={s.error} onRetry={s.reload} /> : !s.data ? <Placeholder lines={6} /> : (
        <div role="tabpanel" className="settings-body">
          {tab === "models" && <ModelsTab s={s.data} owner={owner} save={save} />}
          {tab === "llm" && <LlmTab s={s.data} owner={owner} save={save} />}
          {tab === "folders" && <FoldersTab owner={owner} />}
          {tab === "collections" && <CollectionsTab />}
          {tab === "agents" && <AgentsTab />}
          {tab === "system" && <SystemTab s={s.data} owner={owner} save={save} />}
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

function ModelsTab({ s, owner, save }: { s: Settings; owner: boolean; save: (p: Partial<Settings>) => Promise<void> }) {
  const [min, setMin] = useState(s.linksMinSemantic);
  const toggle = (id: string) => {
    const next = s.activeEmbedModels.includes(id) ? s.activeEmbedModels.filter((m) => m !== id) : [...s.activeEmbedModels, id];
    if (!next.length) { toast("أبقِ نموذج تضمين واحدًا على الأقل."); return; }
    void save({ activeEmbedModels: next });
  };
  return (
    <section className="panel">
      <h2 className="panel-title">نماذج التضمين</h2>
      <p className="muted small">يبحث كل نموذج مفعّل بالتوازي، وتُدمج النتائج. تفعيل نموذج جديد يعيد تضمين المكتبة في الخلفية.</p>
      <ul className="model-list">
        {EMBED_MODELS.map((m) => (
          <li key={m.id}>
            <label className="check-row">
              <input type="checkbox" disabled={!owner} checked={s.activeEmbedModels.includes(m.id)} onChange={() => toggle(m.id)} />
              <span><strong dir="ltr">{m.label}</strong><span className="muted small"> — {m.note}</span></span>
            </label>
          </li>
        ))}
      </ul>
      <Row title="إعادة الترتيب الدقيق" note="Qwen3-Reranker يقرأ كل مقطع مع السؤال ويعيد ترتيب النتائج. أدق وأبطأ قليلًا.">
        <label className="toggle"><input type="checkbox" disabled={!owner} checked={s.rerankerEnabled} onChange={(e) => void save({ rerankerEnabled: e.target.checked })} /><span>{s.rerankerEnabled ? "مفعّل" : "متوقف"}</span></label>
      </Row>
      <Row title="حد الربط الدلالي" note="أدنى تشابه لربط مستندين تلقائيًا في خريطة الروابط.">
        <div className="range-row">
          <input type="range" min={0.3} max={0.9} step={0.01} value={min} disabled={!owner} onChange={(e) => setMin(Number(e.target.value))} onPointerUp={() => void save({ linksMinSemantic: min })} onKeyUp={() => void save({ linksMinSemantic: min })} aria-label="حد الربط الدلالي" />
          <output dir="ltr">{min.toFixed(2)}</output>
        </div>
      </Row>
    </section>
  );
}

function LlmTab({ s, owner, save }: { s: Settings; owner: boolean; save: (p: Partial<Settings>) => Promise<void> }) {
  const [providers, setProviders] = useState<Provider[]>(s.llmProviders);
  useEffect(() => setProviders(s.llmProviders), [s.llmProviders]);
  const set = (i: number, p: Partial<Provider>) => setProviders(providers.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const [finding, setFinding] = useState<string | null>(null);
  const discover = async (i: number) => {
    const p = providers[i]!;
    setFinding(p.id);
    try {
      const r = await api.settings.discoverModels({ providerId: p.id, baseUrl: p.baseUrl, apiKey: p.apiKey });
      if (!r.ok) return toast(`تعذّر الوصول إلى الخادم: ${r.error ?? ""}`);
      if (!r.models.length) return toast("الخادم يعمل لكنه لا يعرض نماذج محادثة. حمّل نموذجًا فيه ثم أعد المحاولة.");
      set(i, { models: r.models.map((m) => p.models.find((x) => x.id === m.id) ?? m) });
      toast(`وُجد ${modelsCount(r.models.length)}. اضغط «احفظ المزوّدين» لاعتمادها.`);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setFinding(null);
    }
  };
  return (
    <>
      <section className="panel">
        <h2 className="panel-title">النموذج الافتراضي</h2>
        <Row title="للأسئلة والتقارير" note="يمكن اختيار نموذج آخر لكل سؤال من مربع الكتابة.">
          <select disabled={!owner} value={`${s.llmProviderId}::${s.llmModel}`} onChange={(e) => { const [p, m] = e.target.value.split("::"); void save({ llmProviderId: p, llmModel: m }); }}>
            {s.llmProviders.map((p) => <optgroup key={p.id} label={p.label}>{p.models.map((m) => <option key={m.id} value={`${p.id}::${m.id}`}>{m.label}</option>)}</optgroup>)}
          </select>
        </Row>
      </section>
      <section className="panel">
        <h2 className="panel-title">المزوّدون</h2>
        <p className="muted small">أي خادم متوافق مع OpenAI: ‏LM Studio أو vLLM أو Ollama أو خدمة سحابية.</p>
        {providers.map((p, i) => (
          <fieldset key={p.id} className="provider" disabled={!owner}>
            <legend>{p.label}</legend>
            <label className="field"><span>الاسم</span><input value={p.label} onChange={(e) => set(i, { label: e.target.value })} /></label>
            <label className="field"><span>عنوان الخادم</span><input dir="ltr" value={p.baseUrl} onChange={(e) => set(i, { baseUrl: e.target.value })} /></label>
            <label className="field"><span>مفتاح الوصول</span><input dir="ltr" type="password" autoComplete="off" value={p.apiKey} placeholder="اختياري" onChange={(e) => set(i, { apiKey: e.target.value })} /></label>
            <label className="field"><span>النماذج (معرّف واحد في كل سطر)</span>
              <textarea dir="ltr" rows={3} value={p.models.map((m) => m.id).join("\n")} onChange={(e) => set(i, { models: e.target.value.split("\n").map((x) => x.trim()).filter(Boolean).map((id) => ({ id, label: p.models.find((m) => m.id === id)?.label ?? id })) })} />
            </label>
            {owner && <Button size="sm" variant="quiet" icon="search" busy={finding === p.id} onClick={() => void discover(i)}>اكتشف النماذج من الخادم</Button>}
          </fieldset>
        ))}
        {owner && (
          <div className="dialog-actions">
            <Button variant="primary" onClick={() => void save({ llmProviders: providers })}>احفظ المزوّدين</Button>
            <Button variant="quiet" icon="plus" onClick={() => setProviders([...providers, { id: `p-${Date.now()}`, label: "مزوّد جديد", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", models: [] }])}>أضف مزوّدًا</Button>
          </div>
        )}
      </section>
    </>
  );
}

function FoldersTab({ owner }: { owner: boolean }) {
  const list = useAsync(() => api.folders.list(), []);
  const [path, setPath] = useState("");
  const [scanning, setScanning] = useState(false);
  const [remove, setRemove] = useState<string | null>(null);
  return (
    <section className="panel">
      <h2 className="panel-title">المجلدات المراقبة</h2>
      <p className="muted small">يُضاف كل ملف جديد في هذه المجلدات تلقائيًا، ويُعاد فهرسة ما يتغيّر.</p>
      {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : !list.data ? <Placeholder lines={3} /> : !list.data.items.length ? (
        <Empty title="لا مجلدات مراقبة بعد." />
      ) : (
        <ul className="folder-list">
          {list.data.items.map((f) => (
            <li key={f.id}>
              <bdi dir="ltr" className="mono">{f.path}</bdi>
              <span className="muted small">{num(f.addedCount)} ملف{f.lastScanAt ? ` · فُحص ${ago(f.lastScanAt)}` : ""}</span>
              {owner && (
                <>
                  <label className="toggle"><input type="checkbox" checked={f.enabled} onChange={(e) => void api.folders.upsert({ path: f.path, enabled: e.target.checked }).then(list.reload)} /><span>{f.enabled ? "مفعّل" : "متوقف"}</span></label>
                  <IconButton icon="trash" label="إزالة المجلد" onClick={() => setRemove(f.id)} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <form className="inline-form" onSubmit={(e) => { e.preventDefault(); if (path.trim()) void api.folders.upsert({ path: path.trim(), enabled: true, recursive: true }).then(() => { setPath(""); list.reload(); }, (err) => toast(errorText(err))); }}>
          <input dir="ltr" placeholder="/home/user/Documents" value={path} onChange={(e) => setPath(e.target.value)} aria-label="مسار المجلد" />
          <Button type="submit" icon="plus">أضف المجلد</Button>
          <Button variant="quiet" icon="refresh" busy={scanning} onClick={() => { setScanning(true); void api.folders.scan().then((r) => toast(`أضيف ${num(r.added)} وحُدّث ${num(r.updated)}.`), (err) => toast(errorText(err))).finally(() => { setScanning(false); list.reload(); }); }}>افحص الآن</Button>
        </form>
      )}
      <Confirm open={!!remove} onClose={() => setRemove(null)} title="إزالة المجلد" body="يتوقف التطبيق عن مراقبة هذا المجلد. المستندات المضافة منه تبقى في المكتبة." action="أزل" onConfirm={() => remove && void api.folders.remove(remove).then(list.reload)} />
    </section>
  );
}

function CollectionsTab() {
  const list = useAsync(() => api.collections.list(), []);
  const [name, setName] = useState("");
  const [remove, setRemove] = useState<string | null>(null);
  return (
    <section className="panel">
      <h2 className="panel-title">المجموعات</h2>
      {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : !list.data ? <Placeholder lines={3} /> : (
        <ul className="folder-list">
          {list.data.items.map((c) => (
            <li key={c.id}>
              <strong>{c.name}</strong>
              <span className="muted small">{docsCount(c.docCount)}</span>
              <IconButton icon="trash" label={`حذف ${c.name}`} onClick={() => setRemove(c.id)} />
            </li>
          ))}
        </ul>
      )}
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void api.collections.create({ name: name.trim() }).then(() => { setName(""); list.reload(); }, (err) => toast(errorText(err))); }}>
        <input placeholder="اسم المجموعة" value={name} onChange={(e) => setName(e.target.value)} aria-label="اسم المجموعة الجديدة" />
        <Button type="submit" icon="plus">أنشئ مجموعة</Button>
      </form>
      <Confirm open={!!remove} onClose={() => setRemove(null)} title="حذف المجموعة" body="تُحذف المجموعة وحدها. تبقى مستنداتها في المكتبة بلا مجموعة." action="احذف" onConfirm={() => remove && void api.collections.remove(remove).then(list.reload)} />
    </section>
  );
}

const SCOPES: [string, string][] = [["read", "بحث وقراءة"], ["write", "إضافة وربط"], ["agent", "أسئلة وتقارير"]];

function AgentsTab() {
  const list = useAsync(() => mcp.connections(), []);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Set<string>>(new Set(["read"]));
  const [key, setKey] = useState<string | null>(null);
  const [revoke, setRevoke] = useState<string | null>(null);
  const url = `${location.origin}/mcp`;
  const create = () => {
    if (!name.trim() || !scopes.size) return;
    void mcp.createKey({ name: name.trim(), scopes: [...scopes] }).then((r) => { setKey(r.key); setName(""); list.reload(); }, (err) => toast(errorText(err)));
  };
  return (
    <>
      <section className="panel">
        <h2 className="panel-title">ربط وكيل ذكي</h2>
        <p className="muted small">تعمل المكتبة خادمَ MCP، فيستطيع Claude وغيره البحث فيها وقراءتها وسؤالها باسمك. أضف هذا العنوان إلى الوكيل، ثم وافق على طلبه حين يفتح لك صفحة الموافقة.</p>
        <code dir="ltr" className="mono">{url}</code>
        <p className="muted small">مثال في Claude Code: <bdi dir="ltr" className="mono">claude mcp add --transport http maktaba {url}</bdi></p>
      </section>
      <section className="panel">
        <h2 className="panel-title">الوكلاء المتصلون ومفاتيح API</h2>
        {list.error ? <ErrorNote error={list.error} onRetry={list.reload} /> : !list.data ? <Placeholder lines={3} /> : !list.data.length ? (
          <Empty title="لا وكلاء متصلون بعد." />
        ) : (
          <ul className="folder-list">
            {list.data.map((c) => (
              <li key={c.id}>
                <span>{c.kind === "key" ? "مفتاح" : "وكيل"}: <bdi>{c.name ?? c.clientName ?? "بلا اسم"}</bdi></span>
                <span className="muted small">{c.scopes.map((x) => SCOPES.find(([k]) => k === x)?.[1] ?? x).join("، ")} · {c.lastUsed ? `آخر استخدام ${ago(c.lastUsed)}` : "لم يُستخدم"}</span>
                <IconButton icon="trash" label="افصل" onClick={() => setRevoke(c.id)} />
              </li>
            ))}
          </ul>
        )}
        <form className="inline-form" onSubmit={(e) => { e.preventDefault(); create(); }}>
          <input placeholder="اسم المفتاح، مثل: سكربت النسخ" value={name} onChange={(e) => setName(e.target.value)} aria-label="اسم المفتاح" />
          {SCOPES.map(([k, l]) => (
            <label key={k} className="toggle"><input type="checkbox" checked={scopes.has(k)} onChange={(e) => { const n = new Set(scopes); if (e.target.checked) n.add(k); else n.delete(k); setScopes(n); }} /><span>{l}</span></label>
          ))}
          <Button type="submit" icon="plus" disabled={!name.trim() || !scopes.size}>أنشئ مفتاح API</Button>
        </form>
        {key && (
          <div className="key-reveal">
            <Notice tone="warn">انسخ المفتاح الآن: لن يظهر مرة أخرى.</Notice>
            <code dir="ltr" className="mono">{key}</code>
            <span className="muted small">يُرسل في الترويسة <bdi dir="ltr" className="mono">Authorization: Bearer …</bdi> إلى {url}</span>
            <div><Button variant="quiet" icon="copy" onClick={() => void navigator.clipboard.writeText(key).then(() => toast("نُسخ المفتاح."))}>انسخ</Button></div>
          </div>
        )}
      </section>
      <Confirm open={!!revoke} onClose={() => setRevoke(null)} title="فصل الوكيل" body="يتوقف هذا الوكيل أو المفتاح عن العمل فورًا." action="افصل" onConfirm={() => revoke && void mcp.revoke(revoke).then(list.reload, (err) => toast(errorText(err)))} />
    </>
  );
}

function SystemTab({ s, owner, save }: { s: Settings; owner: boolean; save: (p: Partial<Settings>) => Promise<void> }) {
  const h = useAsync(() => api.system.health(), []);
  return (
    <>
      <section className="panel">
        <h2 className="panel-title">الخدمات</h2>
        {h.error ? <ErrorNote error={h.error} onRetry={h.reload} /> : !h.data ? <Placeholder lines={4} /> : (
          <>
            <dl className="kv">
              <dt>خدمة النماذج</dt><dd>{h.data.worker.ok ? `تعمل · ${h.data.worker.version ?? ""} · ${num(h.data.worker.ms)} ملّي` : "متوقفة — البحث نصي فقط"}</dd>
              <dt>نموذج اللغة</dt><dd>{h.data.llm.ok ? <><bdi dir="ltr">{h.data.llm.model}</bdi> · {num(h.data.llm.ms)} ملّي</> : "غير متاح"}</dd>
              <dt>المستندات</dt><dd>{num(h.data.counts.documents)} · جاهز {num(h.data.counts.ready)} · قيد المعالجة {num(h.data.counts.processing)} · تعذّر {num(h.data.counts.failed)}</dd>
              <dt>المقاطع</dt><dd>{num(h.data.counts.chunks)}</dd>
              <dt>قائمة الانتظار</dt><dd>{num(h.data.queue.pending)} منتظرة · {num(h.data.queue.running)} قيد التشغيل</dd>
            </dl>
            <ul className="model-status">
              {Object.entries(h.data.worker.models).map(([m, ok]) => <li key={m}><span className={`health-dot ${ok ? "is-ok" : ""}`} aria-hidden="true" /> <bdi dir="ltr">{m}</bdi> <span className="muted small">{ok ? "محمّل" : "غير مفعّل"}</span></li>)}
            </ul>
            <Button variant="quiet" icon="refresh" onClick={h.reload}>أعد الفحص</Button>
          </>
        )}
      </section>
      {owner && (
        <section className="panel">
          <h2 className="panel-title">الحسابات</h2>
          <Row title="السماح بإنشاء حسابات جديدة" note="أوقفه بعد أن ينضم فريقك.">
            <label className="toggle"><input type="checkbox" checked={s.signUpOpen} onChange={(e) => void save({ signUpOpen: e.target.checked })} /><span>{s.signUpOpen ? "مفتوح" : "مغلق"}</span></label>
          </Row>
          <Row title="روابط الشبكة المحلية" note="السماح بإضافة روابط من عناوين داخلية (localhost وما شابه).">
            <label className="toggle"><input type="checkbox" checked={s.allowPrivateUrls} onChange={(e) => void save({ allowPrivateUrls: e.target.checked })} /><span>{s.allowPrivateUrls ? "مسموح" : "ممنوع"}</span></label>
          </Row>
        </section>
      )}
    </>
  );
}
