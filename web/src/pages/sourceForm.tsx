/* The per-kind source config form, shared by the wizard and the source page (CONTRACT §1 sources). */
import { api } from "../lib/api";
import { every, num } from "../lib/format";
import { useAsync } from "../lib/hooks";
import type { Pagination, RestConfig, Schedule, SourceConfig, SourceKind, TableSpec } from "../lib/types";
import { Button, IconButton, Notice } from "../components/ui";

/** Form state: strings while editing, converted to the contract config by draftToConfig. */
export type Draft = {
  path: string;
  recursive: boolean;
  extensions: string;
  urls: string;
  url: string;
  method: "GET" | "POST";
  headers: string;
  body: string;
  itemsPath: string;
  idField: string;
  pagination: Pagination;
  maxPages: string;
  incrementalField: string;
  incrementalParam: string;
  tables: TableSpec[];
};

export function defaultDraft(kind: SourceKind): Draft {
  return {
    path: kind === "sqlite" ? "" : "",
    recursive: true,
    extensions: kind === "folder" ? "pdf, docx, md, txt" : "",
    urls: "",
    url: "",
    method: "GET",
    headers: "Accept: application/json",
    body: "",
    itemsPath: "",
    idField: "id",
    pagination: { type: "none" },
    maxPages: "",
    incrementalField: "",
    incrementalParam: "",
    tables: [{ name: "", idColumn: "id" }],
  };
}

export function configToDraft(kind: SourceKind, config: SourceConfig): Draft {
  const d = defaultDraft(kind);
  const c = config as Record<string, unknown>;
  if (kind === "folder") Object.assign(d, { path: c.path ?? "", recursive: !!c.recursive, extensions: ((c.extensions as string[]) ?? []).join(", ") });
  if (kind === "url") d.urls = ((c.urls as string[]) ?? []).join("\n");
  if (kind === "rest_api") {
    const r = config as RestConfig;
    Object.assign(d, {
      url: r.url ?? "",
      method: r.method ?? "GET",
      headers: Object.entries(r.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n"),
      body: r.body === undefined || r.body === null ? "" : JSON.stringify(r.body, null, 2),
      itemsPath: r.itemsPath ?? "",
      idField: r.idField ?? "id",
      pagination: r.pagination ?? { type: "none" },
      maxPages: r.maxPages ? String(r.maxPages) : "",
      incrementalField: r.incrementalField ?? "",
      incrementalParam: r.incrementalParam ?? "",
    });
  }
  if (kind === "sqlite") d.path = String(c.path ?? "");
  if (kind === "sqlite" || kind === "postgres") d.tables = ((c.tables as TableSpec[]) ?? []).map((t) => ({ ...t }));
  return d;
}

const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && v !== undefined && v !== null)) as T;

export function draftToConfig(kind: SourceKind, d: Draft): SourceConfig {
  switch (kind) {
    case "folder": {
      const ext = d.extensions.split(/[,\s،]+/).map((x) => x.replace(/^\./, "").trim().toLowerCase()).filter(Boolean);
      return { path: d.path.trim(), recursive: d.recursive, ...(ext.length ? { extensions: ext } : {}) };
    }
    case "upload":
      return {};
    case "url":
      return { urls: d.urls.split(/\n+/).map((u) => u.trim()).filter(Boolean) };
    case "rest_api": {
      const headers: Record<string, string> = {};
      for (const line of d.headers.split("\n")) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      let body: unknown;
      if (d.method === "POST" && d.body.trim()) {
        try {
          body = JSON.parse(d.body);
        } catch {
          body = d.body;
        }
      }
      const p = clean(d.pagination) as Pagination;
      return clean({
        url: d.url.trim(),
        method: d.method,
        headers: Object.keys(headers).length ? headers : undefined,
        body,
        itemsPath: d.itemsPath.trim(),
        idField: d.idField.trim(),
        pagination: { ...p, type: d.pagination.type },
        maxPages: d.maxPages ? Number(d.maxPages) : undefined,
        incrementalField: d.incrementalField.trim() || undefined,
        incrementalParam: d.incrementalParam.trim() || undefined,
      }) as RestConfig & { itemsPath: string };
    }
    case "sqlite":
    case "postgres": {
      const tables = d.tables.filter((t) => t.name.trim()).map((t) => clean({ name: t.name.trim(), idColumn: t.idColumn.trim(), updatedColumn: t.updatedColumn?.trim(), query: t.query?.trim() }) as TableSpec);
      return kind === "sqlite" ? { path: d.path.trim(), tables } : { tables };
    }
  }
}

export const needsSecret = (kind: SourceKind) => kind === "postgres";

/** Client-side checks before the server's own (sources:test validates for real). */
export function validateDraft(kind: SourceKind, d: Draft): string | null {
  if (kind === "folder" && !d.path.trim()) return "اكتب مسار المجلد على هذا الجهاز.";
  if (kind === "url" && !d.urls.trim()) return "أضف رابطًا واحدًا على الأقل.";
  if (kind === "rest_api") {
    if (!/^https?:\/\//i.test(d.url.trim())) return "اكتب عنوان الواجهة كاملًا، يبدأ بـ http:// أو https://.";
    if (!d.idField.trim()) return "حدد حقل المعرّف في كل عنصر.";
    if (d.method === "POST" && d.body.trim()) {
      try {
        JSON.parse(d.body);
      } catch {
        return "جسم الطلب ليس JSON صالحًا.";
      }
    }
  }
  if (kind === "sqlite" && !d.path.trim()) return "اكتب مسار ملف قاعدة البيانات.";
  if (kind === "sqlite" || kind === "postgres") {
    const t = d.tables.filter((x) => x.name.trim());
    if (!t.length) return "أضف جدولًا واحدًا على الأقل.";
    if (t.some((x) => !x.idColumn.trim())) return "حدد عمود المعرّف لكل جدول.";
    if (t.some((x) => x.query && !/^\s*(select|with)\b/i.test(x.query))) return "الاستعلام المخصص يجب أن يكون SELECT فقط.";
  }
  return null;
}

/* ------------------------------------------------------------------ form */

type FormProps = { kind: SourceKind; draft: Draft; onChange: (d: Draft) => void; secretRef: string | null; onSecret: (s: string | null) => void };

export function ConfigForm({ kind, draft: d, onChange, secretRef, onSecret }: FormProps) {
  const set = (p: Partial<Draft>) => onChange({ ...d, ...p });
  switch (kind) {
    case "folder":
      return (
        <>
          <label className="field">
            <span>مسار المجلد</span>
            <input value={d.path} onChange={(e) => set({ path: e.target.value })} dir="ltr" className="mono-input" placeholder="/home/user/Documents/archive" />
            <small className="muted">مسار مطلق على هذا الجهاز. يقرأ الخادم الملفات منه ولا يغيّرها.</small>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={d.recursive} onChange={(e) => set({ recursive: e.target.checked })} />
            <span>اشمل المجلدات الفرعية</span>
          </label>
          <label className="field">
            <span>الامتدادات <span className="muted">(اختياري)</span></span>
            <input value={d.extensions} onChange={(e) => set({ extensions: e.target.value })} dir="ltr" className="mono-input" placeholder="pdf, docx, md" />
            <small className="muted">اتركه فارغًا لقراءة كل الصيغ التي يحلّلها Docling.</small>
          </label>
        </>
      );
    case "upload":
      return <p className="muted">لا إعداد لهذا النوع. بعد الحفظ ترفع الملفات أو تكتب الملاحظات من صفحة المصدر، ويستطيع الوكلاء إضافة سجلات إليه عبر MCP.</p>;
    case "url":
      return (
        <label className="field">
          <span>الروابط، رابط في كل سطر</span>
          <textarea rows={6} value={d.urls} onChange={(e) => set({ urls: e.target.value })} dir="ltr" className="mono-input" placeholder={"https://example.org/report.pdf\nhttps://example.org/news"} />
        </label>
      );
    case "rest_api":
      return <RestForm d={d} set={set} secretRef={secretRef} onSecret={onSecret} />;
    case "sqlite":
      return (
        <>
          <label className="field">
            <span>مسار ملف القاعدة</span>
            <input value={d.path} onChange={(e) => set({ path: e.target.value })} dir="ltr" className="mono-input" placeholder="/var/lib/app/data.sqlite" />
            <small className="muted">يُفتح للقراءة فقط.</small>
          </label>
          <TablesEditor tables={d.tables} onChange={(tables) => set({ tables })} />
        </>
      );
    case "postgres":
      return (
        <>
          <SecretPicker value={secretRef} onChange={onSecret} required label="سر رابط الاتصال" hint="قيمته رابط بالشكل postgres://user:pass@host:5432/db. كل استعلام يجري في معاملة READ ONLY مع مهلة." />
          <TablesEditor tables={d.tables} onChange={(tables) => set({ tables })} />
        </>
      );
  }
}

function RestForm({ d, set, secretRef, onSecret }: { d: Draft; set: (p: Partial<Draft>) => void; secretRef: string | null; onSecret: (s: string | null) => void }) {
  const p = d.pagination;
  const setP = (x: Partial<Pagination>) => set({ pagination: { ...p, ...x } });
  return (
    <>
      <div className="field-row">
        <label className="field field-narrow">
          <span>الطريقة</span>
          <select value={d.method} onChange={(e) => set({ method: e.target.value as "GET" | "POST" })} dir="ltr">
            <option value="GET">GET</option>
            <option value="POST">POST</option>
          </select>
        </label>
        <label className="field grow">
          <span>العنوان</span>
          <input value={d.url} onChange={(e) => set({ url: e.target.value })} dir="ltr" className="mono-input" placeholder="https://api.example.com/v1/tickets" />
        </label>
      </div>
      <SecretPicker value={secretRef} onChange={onSecret} label="سر المصادقة (اختياري)" hint="تُرسل قيمته في الترويسة Authorization كما هي (مثل Bearer …)، إلا إن كتبت {{secret}} في إحدى الترويسات فتحل محله." />
      <label className="field">
        <span>الترويسات، ترويسة في كل سطر</span>
        <textarea rows={3} value={d.headers} onChange={(e) => set({ headers: e.target.value })} dir="ltr" className="mono-input" placeholder={"Accept: application/json\nX-Api-Key: {{secret}}"} />
      </label>
      {d.method === "POST" && (
        <label className="field">
          <span>جسم الطلب (JSON)</span>
          <textarea rows={4} value={d.body} onChange={(e) => set({ body: e.target.value })} dir="ltr" className="mono-input" placeholder='{"status": "open"}' />
        </label>
      )}
      <div className="field-row">
        <label className="field grow">
          <span>مسار مصفوفة العناصر</span>
          <input value={d.itemsPath} onChange={(e) => set({ itemsPath: e.target.value })} dir="ltr" className="mono-input" placeholder="data.items" />
          <small className="muted">مسار بالنقاط داخل الرد. اتركه فارغًا إن كان الرد نفسه مصفوفة.</small>
        </label>
        <label className="field grow">
          <span>حقل المعرّف</span>
          <input value={d.idField} onChange={(e) => set({ idField: e.target.value })} dir="ltr" className="mono-input" placeholder="id" />
        </label>
      </div>

      <fieldset className="subform">
        <legend>الترقيم</legend>
        <div className="field-row">
          <label className="field">
            <span>النوع</span>
            <select value={p.type} onChange={(e) => set({ pagination: defaultPagination(e.target.value as Pagination["type"]) })}>
              <option value="none">بلا ترقيم — صفحة واحدة</option>
              <option value="page">رقم الصفحة (page=1, 2, …)</option>
              <option value="offset">إزاحة (offset=0, 100, …)</option>
              <option value="cursor">مؤشر من الرد (cursor)</option>
              <option value="link_header">ترويسة Link (rel=next)</option>
            </select>
          </label>
          {p.type !== "none" && (
            <label className="field field-narrow">
              <span>أقصى عدد صفحات</span>
              <input type="number" min={1} value={d.maxPages} onChange={(e) => set({ maxPages: e.target.value })} dir="ltr" placeholder="50" />
            </label>
          )}
        </div>
        {(p.type === "page" || p.type === "offset" || p.type === "cursor") && (
          <div className="field-row">
            <label className="field grow">
              <span>{p.type === "cursor" ? "معامل المؤشر في الطلب" : p.type === "page" ? "معامل رقم الصفحة" : "معامل الإزاحة"}</span>
              <input value={p.param ?? ""} onChange={(e) => setP({ param: e.target.value })} dir="ltr" className="mono-input" />
            </label>
            {p.type === "cursor" && (
              <label className="field grow">
                <span>مسار المؤشر التالي في الرد</span>
                <input value={p.cursorPath ?? ""} onChange={(e) => setP({ cursorPath: e.target.value })} dir="ltr" className="mono-input" placeholder="meta.next" />
              </label>
            )}
          </div>
        )}
        {p.type !== "none" && (
          <div className="field-row">
            <label className="field grow">
              <span>معامل حجم الصفحة</span>
              <input value={p.sizeParam ?? ""} onChange={(e) => setP({ sizeParam: e.target.value })} dir="ltr" className="mono-input" placeholder="per_page" />
            </label>
            <label className="field field-narrow">
              <span>الحجم</span>
              <input type="number" min={1} value={p.size ?? ""} onChange={(e) => setP({ size: e.target.value ? Number(e.target.value) : undefined })} dir="ltr" placeholder="100" />
            </label>
          </div>
        )}
      </fieldset>

      <fieldset className="subform">
        <legend>المزامنة التزايدية <span className="muted">(اختياري)</span></legend>
        <p className="muted small">إن كان في العناصر حقل وقت تعديل، تطلب المكتبة ما تغيّر بعد آخر مزامنة فقط.</p>
        <div className="field-row">
          <label className="field grow">
            <span>حقل وقت التعديل في العنصر</span>
            <input value={d.incrementalField} onChange={(e) => set({ incrementalField: e.target.value })} dir="ltr" className="mono-input" placeholder="updated_at" />
          </label>
          <label className="field grow">
            <span>معامل الطلب</span>
            <input value={d.incrementalParam} onChange={(e) => set({ incrementalParam: e.target.value })} dir="ltr" className="mono-input" placeholder="updated_since" />
          </label>
        </div>
      </fieldset>
    </>
  );
}

function defaultPagination(type: Pagination["type"]): Pagination {
  switch (type) {
    case "page": return { type, param: "page", sizeParam: "per_page", size: 100 };
    case "offset": return { type, param: "offset", sizeParam: "limit", size: 100 };
    case "cursor": return { type, param: "cursor", cursorPath: "meta.next", sizeParam: "limit", size: 100 };
    case "link_header": return { type, sizeParam: "per_page", size: 100 };
    default: return { type: "none" };
  }
}

function TablesEditor({ tables, onChange }: { tables: TableSpec[]; onChange: (t: TableSpec[]) => void }) {
  const set = (i: number, p: Partial<TableSpec>) => onChange(tables.map((t, j) => (j === i ? { ...t, ...p } : t)));
  return (
    <fieldset className="subform">
      <legend>الجداول</legend>
      <p className="muted small">كل جدول يصير مجموعة بيانات. مع عمود وقت التعديل تُقرأ الصفوف الجديدة والمعدّلة فقط؛ بدونه يُقرأ الجدول كاملًا ويُقارن كل صف ببصمته.</p>
      <ul className="tables-editor">
        {tables.map((t, i) => (
          <li key={i}>
            <div className="field-row">
              <label className="field grow">
                <span>الجدول</span>
                <input value={t.name} onChange={(e) => set(i, { name: e.target.value })} dir="ltr" className="mono-input" placeholder="customers" />
              </label>
              <label className="field grow">
                <span>عمود المعرّف</span>
                <input value={t.idColumn} onChange={(e) => set(i, { idColumn: e.target.value })} dir="ltr" className="mono-input" placeholder="id" />
              </label>
              <label className="field grow">
                <span>عمود وقت التعديل <span className="muted">(اختياري)</span></span>
                <input value={t.updatedColumn ?? ""} onChange={(e) => set(i, { updatedColumn: e.target.value })} dir="ltr" className="mono-input" placeholder="updated_at" />
              </label>
              <IconButton icon="trash" label={`احذف الجدول ${t.name || i + 1}`} onClick={() => onChange(tables.filter((_, j) => j !== i))} disabled={tables.length === 1} />
            </div>
            <details className="query-toggle" open={!!t.query}>
              <summary>استعلام مخصص بدل الجدول كاملًا</summary>
              <textarea rows={3} value={t.query ?? ""} onChange={(e) => set(i, { query: e.target.value })} dir="ltr" className="mono-input" placeholder={`SELECT * FROM ${t.name || "orders"} WHERE status <> 'draft'`} />
              <small className="muted">SELECT فقط. اسم الجدول أعلاه يصير مفتاح مجموعة البيانات.</small>
            </details>
          </li>
        ))}
      </ul>
      <Button size="sm" icon="plus" onClick={() => onChange([...tables, { name: "", idColumn: "id" }])}>أضف جدولًا</Button>
    </fieldset>
  );
}

/** Picks a LAKE_SECRET_* name from sources:secrets; values never leave the server. */
export function SecretPicker({ value, onChange, label, hint, required }: { value: string | null; onChange: (s: string | null) => void; label: string; hint: string; required?: boolean }) {
  const secrets = useAsync(() => api.sources.secrets(), []);
  const names = secrets.data?.names ?? [];
  const missing = value && secrets.data && !names.includes(value);
  return (
    <div className="field secret-field">
      <span>{label}</span>
      <div className="field-row">
        <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)} dir="ltr" className="mono-input grow" aria-label={label} required={required}>
          <option value="">{required ? "اختر سرًا…" : "بلا سر"}</option>
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
          {missing && <option value={value!}>{value} (غير موجود)</option>}
        </select>
        <IconButton icon="refresh" label="حدّث قائمة الأسرار" onClick={secrets.reload} />
      </div>
      <small className="muted">{hint}</small>
      {secrets.error ? <small className="form-error">تعذّر جلب قائمة الأسرار.</small> : secrets.data && !names.length ? <small className="tone-busy">لا أسرار بعد في البيئة.</small> : null}
      {missing && <small className="form-error">هذا السر غير موجود في بيئة الخادم الآن.</small>}
      <NoticeSecretFile />
    </div>
  );
}

const PRESETS = [15, 30, 60, 360, 1440];

export function ScheduleField({ value, onChange, kind }: { value: Schedule; onChange: (s: Schedule) => void; kind: SourceKind }) {
  const custom = value !== null && !PRESETS.includes(value.everyMinutes);
  return (
    <fieldset className="radio-list">
      <legend className="visually-hidden">الجدول</legend>
      <label className="check-row">
        <input type="radio" name="schedule" checked={value === null} onChange={() => onChange(null)} />
        <span><strong>يدوي فقط</strong><span className="muted small"> — {kind === "upload" ? "يُحدَّث حين تضيف ملفًا أو يضيف وكيل سجلًا." : "تزامنه بزر «زامن الآن» أو يطلبه وكيل."}</span></span>
      </label>
      {PRESETS.map((m) => (
        <label key={m} className="check-row">
          <input type="radio" name="schedule" checked={value?.everyMinutes === m} onChange={() => onChange({ everyMinutes: m })} />
          <span>{every(m)}</span>
        </label>
      ))}
      <label className="check-row">
        <input type="radio" name="schedule" checked={custom} onChange={() => onChange({ everyMinutes: 120 })} />
        <span className="inline-num">
          كل
          <input
            type="number"
            min={1}
            max={10080}
            value={custom ? value!.everyMinutes : ""}
            placeholder="120"
            aria-label="عدد الدقائق"
            onFocus={() => !custom && onChange({ everyMinutes: 120 })}
            onChange={(e) => onChange({ everyMinutes: Math.max(1, Math.round(Number(e.target.value) || 1)) })}
            dir="ltr"
          />
          دقيقة
        </span>
      </label>
    </fieldset>
  );
}

export function ConfigSummary({ kind, config }: { kind: SourceKind; config: SourceConfig }) {
  const c = config as Record<string, unknown>;
  if (kind === "folder") return <bdi className="mono" dir="ltr">{String(c.path)}{c.recursive ? " (recursive)" : ""}</bdi>;
  if (kind === "url") return <>{num((c.urls as string[]).length)} روابط</>;
  if (kind === "rest_api") {
    const p = c.pagination as Pagination;
    return <bdi className="mono" dir="ltr">{String(c.method)} {String(c.url)} · items: {String(c.itemsPath) || "(root)"} · id: {String(c.idField)} · {p.type}</bdi>;
  }
  if (kind === "sqlite" || kind === "postgres") {
    const t = c.tables as TableSpec[];
    return (
      <>
        {kind === "sqlite" && <><bdi className="mono" dir="ltr">{String(c.path)}</bdi> · </>}
        {t.map((x) => x.name).join("، ")}
      </>
    );
  }
  return <>بلا إعداد</>;
}

export function NoticeSecretFile() {
  return (
    <Notice>
      لا تُحفظ قيمة السر في المكتبة. اكتبها في <bdi className="mono" dir="ltr">.env.local</bdi> على هذا الجهاز بالشكل
      {" "}<bdi className="mono" dir="ltr">LAKE_SECRET_NAME=…</bdi> ثم أعد تشغيل الخادم، واختر اسمها هنا.
    </Notice>
  );
}
