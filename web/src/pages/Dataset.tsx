/* /datasets/:id — schema with editable roles, mapping, embed toggle, records with filters, labels, links. */
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import {
  ago,
  cell,
  date,
  errorText,
  FIELD_ROLE,
  FIELD_TYPE,
  fieldsCount,
  LINK_KIND,
  num,
  pct,
  recordsCount,
  RECORD_STATUS,
  SOURCE_KIND,
} from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { DatasetDetail, Field, FieldRole, Mapping, RecordStatus, RecordSummary, Where, WhereOp } from "../lib/types";
import { LinkExpr } from "./Map";
import { Button, Chip, Dialog, Empty, ErrorNote, Icon, IconButton, Meter, Notice, Placeholder, Status, Tabs, toast } from "../components/ui";

const TABS = [["records", "السجلات"], ["schema", "البنية والتعيين"], ["links", "الروابط والتصنيفات"]] as const;
type Tab = (typeof TABS)[number][0];

export function DatasetPage({ id }: { id: string }) {
  const { query } = useRoute();
  const tab = (TABS.find(([k]) => k === query.get("tab"))?.[0] ?? "records") as Tab;
  const ds = useAsync(() => api.datasets.get(id), [id], { pollMs: 2000, keepPolling: (d) => d.pendingCount > 0 });
  const [edit, setEdit] = useState(false);
  useDocumentTitle(ds.data?.name ?? "مجموعة بيانات");

  if (ds.error && !ds.data)
    return (
      <div className="page">
        <Link to="/" className="back-link"><Icon name="back" size={16} />خريطة البيانات</Link>
        <ErrorNote error={ds.error} onRetry={ds.reload} />
      </div>
    );
  if (!ds.data)
    return (
      <div className="page" aria-busy="true">
        <Placeholder lines={2} />
        <Placeholder lines={10} block />
      </div>
    );
  const d = ds.data;
  const share = d.recordCount ? d.embeddedCount / d.recordCount : 0;

  return (
    <div className="page">
      <Link to={`/sources/${d.sourceId}`} className="back-link"><Icon name="back" size={16} />{d.sourceName}</Link>
      <header className="page-head">
        <div className="head-main">
          <h1 className="title-with-icon"><Icon name={d.kind === "documents" ? "doc" : "table"} size={26} /> <bdi>{d.name}</bdi></h1>
          {d.description && <p className="lede-ui" dir="auto">{d.description}</p>}
          <p className="muted meta-wrap">
            {SOURCE_KIND[d.sourceKind]} · <bdi className="mono" dir="ltr">{d.key}</bdi> · {recordsCount(d.recordCount)} · {fieldsCount(d.schema.length)} · آخر مزامنة {ago(d.lastSyncAt)}
          </p>
        </div>
        <div className="head-actions">
          <Button icon="edit" onClick={() => setEdit(true)}>عدّل الاسم والوصف</Button>
          <Link to={`/explore?dataset=${d.id}`} className="btn btn-secondary btn-md"><Icon name="search" />ابحث فيها</Link>
        </div>
      </header>

      <div className="ds-strip">
        <div><span className="muted small">مضمّنة</span><strong className="nums">{num(d.embeddedCount)}</strong>{d.embed ? <Meter value={share} label={pct(share)} /> : <span className="muted small">التضمين متوقف</span>}</div>
        <div><span className="muted small">في الانتظار</span><strong className={`nums${d.pendingCount ? " tone-busy" : ""}`}>{num(d.pendingCount)}</strong></div>
        <div><span className="muted small">أخطاء</span><strong className={`nums${d.errorCount ? " tone-error" : ""}`}>{num(d.errorCount)}</strong></div>
        <div><span className="muted small">روابط مع مجموعات أخرى</span><strong className="nums">{num(d.links.length)}</strong></div>
      </div>

      <Tabs tabs={TABS} value={tab} onChange={(t) => navigate(`/datasets/${id}?tab=${t}`, { replace: true })} label="أقسام مجموعة البيانات" />
      <div role="tabpanel">
        {tab === "records" && <RecordsTab d={d} />}
        {tab === "schema" && <SchemaTab d={d} onSaved={ds.reload} />}
        {tab === "links" && <LinksTab d={d} onChanged={ds.reload} />}
      </div>
      <EditDialog d={d} open={edit} onClose={() => setEdit(false)} onSaved={ds.reload} />
    </div>
  );
}

/* ---------------------------------------------------------------- records */

type Filter = { field: string; op: WhereOp; value: string };
const OPS: [WhereOp, string][] = [
  ["eq", "يساوي"],
  ["ne", "لا يساوي"],
  ["contains", "يحتوي"],
  ["gt", "أكبر من"],
  ["gte", "أكبر من أو يساوي"],
  ["lt", "أصغر من"],
  ["lte", "أصغر من أو يساوي"],
  ["in", "أحد القيم"],
];
const OP_LABEL = Object.fromEntries(OPS) as Record<WhereOp, string>;

function parseValue(v: string, f: Field | undefined, op: WhereOp): unknown {
  if (op === "in") return v.split(/[,،]/).map((x) => parseValue(x.trim(), f, "eq"));
  if (f?.type === "number" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  if (f?.type === "boolean") return v === "true" || v === "نعم";
  return v;
}

function RecordsTab({ d }: { d: DatasetDetail }) {
  const [filters, setFilters] = useState<Filter[]>([]);
  const [status, setStatus] = useState<RecordStatus | "">("");
  const [labelId, setLabelId] = useState(() => routeLabel());
  const [sort, setSort] = useState<{ field: string; dir: "asc" | "desc" } | null>(d.mapping.dateField ? { field: d.mapping.dateField, dir: "desc" } : null);
  const [draft, setDraft] = useState<Filter>({ field: d.schema[0]?.name ?? "", op: "eq", value: "" });
  const [extra, setExtra] = useState<RecordSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [more, setMore] = useState(false);

  const where = useMemo(() => {
    const w: Where = {};
    for (const f of filters) w[f.field] = f.op === "eq" ? parseValue(f.value, d.schema.find((x) => x.name === f.field), "eq") : { op: f.op, value: parseValue(f.value, d.schema.find((x) => x.name === f.field), f.op) };
    if (status) w.status = status;
    if (labelId) w.labelId = labelId;
    return w;
  }, [filters, status, labelId, d.schema]);
  const key = JSON.stringify([where, sort]);
  const page = useAsync(() => api.datasets.records({ id: d.id, where, sort: sort ?? undefined, limit: 50 }), [d.id, key, d.recordCount, d.pendingCount]);
  useEffect(() => {
    setExtra([]);
    setCursor(null);
  }, [key]);
  const labels = useAsync(() => api.labels.list(), []);

  const rows = [...(page.data?.items ?? []), ...extra];
  const next = cursor ?? page.data?.nextCursor ?? null;
  const loadMore = async () => {
    if (!next) return;
    setMore(true);
    try {
      const r = await api.datasets.records({ id: d.id, where, sort: sort ?? undefined, limit: 50, cursor: next });
      setExtra((x) => [...x, ...r.items]);
      setCursor(r.nextCursor ?? "");
    } catch (e) {
      toast(errorText(e));
    } finally {
      setMore(false);
    }
  };

  const cols = d.schema.filter((f) => f.name !== d.mapping.titleField && f.type !== "text" && f.type !== "json").slice(0, 5);
  const addFilter = () => {
    if (!draft.field || draft.value.trim() === "") return;
    setFilters([...filters.filter((f) => !(f.field === draft.field && f.op === draft.op)), { ...draft, value: draft.value.trim() }]);
    setDraft({ ...draft, value: "" });
  };

  return (
    <div className="records-tab">
      <form
        className="filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          addFilter();
        }}
        aria-label="تصفية السجلات"
      >
        <Icon name="filter" />
        <select aria-label="الحقل" value={draft.field} onChange={(e) => setDraft({ ...draft, field: e.target.value })} dir="ltr">
          {d.schema.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}
        </select>
        <select aria-label="الشرط" value={draft.op} onChange={(e) => setDraft({ ...draft, op: e.target.value as WhereOp })}>
          {OPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <input aria-label="القيمة" value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })} dir="auto" placeholder={draft.op === "in" ? "قيمة، قيمة" : "القيمة"} list={`samples-${draft.field}`} />
        <datalist id={`samples-${draft.field}`}>
          {d.schema.find((f) => f.name === draft.field)?.samples.map((s) => <option key={s} value={s} />)}
        </datalist>
        <Button type="submit" size="sm" icon="plus">أضف شرطًا</Button>
        <span className="grow" />
        <select aria-label="حالة المعالجة" value={status} onChange={(e) => setStatus(e.target.value as RecordStatus | "")}>
          <option value="">كل الحالات</option>
          {(Object.keys(RECORD_STATUS) as RecordStatus[]).map((s) => <option key={s} value={s}>{RECORD_STATUS[s]}</option>)}
        </select>
        <select aria-label="التصنيف" value={labelId} onChange={(e) => setLabelId(e.target.value)}>
          <option value="">كل التصنيفات</option>
          {labels.data?.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <select
          aria-label="الترتيب"
          value={sort ? `${sort.field}:${sort.dir}` : ""}
          onChange={(e) => {
            const [field, dir] = e.target.value.split(":");
            setSort(field ? { field, dir: dir as "asc" | "desc" } : null);
          }}
        >
          <option value="">الترتيب الافتراضي</option>
          {d.schema.filter((f) => f.type !== "text" && f.type !== "json").flatMap((f) => [
            <option key={`${f.name}:desc`} value={`${f.name}:desc`}>{f.name} ↓ تنازلي</option>,
            <option key={`${f.name}:asc`} value={`${f.name}:asc`}>{f.name} ↑ تصاعدي</option>,
          ])}
        </select>
      </form>
      {(filters.length > 0 || status || labelId) && (
        <div className="chip-row active-filters">
          {filters.map((f) => (
            <Chip key={`${f.field}-${f.op}`} active onClick={() => setFilters(filters.filter((x) => x !== f))} aria-label={`أزل الشرط ${f.field}`}>
              <bdi className="mono" dir="ltr">{f.field}</bdi> {OP_LABEL[f.op]} <bdi>{f.value}</bdi> <Icon name="x" size={14} />
            </Chip>
          ))}
          {status && <Chip active onClick={() => setStatus("")}>{RECORD_STATUS[status]} <Icon name="x" size={14} /></Chip>}
          {labelId && <Chip active onClick={() => setLabelId("")}>{labels.data?.find((l) => l.id === labelId)?.name ?? labelId} <Icon name="x" size={14} /></Chip>}
          <button type="button" className="link-btn" onClick={() => { setFilters([]); setStatus(""); setLabelId(""); }}>امسح الكل</button>
        </div>
      )}

      {page.error && !page.data ? (
        <ErrorNote error={page.error} onRetry={page.reload} />
      ) : !page.data ? (
        <Placeholder lines={10} block />
      ) : rows.length === 0 ? (
        <Empty title={filters.length || status || labelId ? "لا سجلات تطابق هذه الشروط." : "لا سجلات في هذه المجموعة بعد."}>
          {filters.length > 0 && "جرّب شرطًا أوسع أو أزل أحد الشروط."}
        </Empty>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">العنوان</th>
                  {cols.map((f) => <th key={f.name} scope="col"><bdi dir="ltr">{f.name}</bdi></th>)}
                  <th scope="col">التصنيفات</th>
                  <th scope="col">الحالة</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="cell-title">
                      <Link to={`/records/${r.id}`} className="row-title" dir="auto">{r.title || "بلا عنوان"}</Link>
                      {r.snippet && <div className="muted small clamp-1" dir="auto">{r.snippet}</div>}
                    </td>
                    {cols.map((f) => <td key={f.name} className="cell-clip" dir="auto" title={cell(r.fields[f.name])}>{fieldCell(f, r.fields[f.name])}</td>)}
                    <td>{r.labels.length ? <span className="label-list">{r.labels.map((l) => <span key={l} className="tag">{l}</span>)}</span> : <span className="muted">—</span>}</td>
                    <td><RecordStatusBadge status={r.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small table-foot">
            يُعرض {num(rows.length)}{!next && !filters.length && !status && !labelId ? ` من ${num(d.recordCount)}` : ""}
            {next && <Button size="sm" variant="quiet" busy={more} onClick={() => void loadMore()}>اعرض المزيد</Button>}
          </p>
        </>
      )}
    </div>
  );
}

/** The ?label= of the current URL, read once when the records tab mounts. */
function routeLabel(): string {
  return new URLSearchParams(location.search).get("label") ?? "";
}

/** Ids and keys stay as written (no thousands separators); dates read as dates. */
export function fieldCell(f: Field, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (f.role === "id" || /(^id$|_id$|_ref$|^code$)/i.test(f.name)) return String(v);
  if (f.type === "date" && typeof v === "string") return shortDate(v);
  return cell(v);
}

function shortDate(s: string) {
  const t = Date.parse(s);
  return Number.isNaN(t) ? s : date(t);
}

export function RecordStatusBadge({ status }: { status: RecordStatus }) {
  const tone = status === "ready" ? "ok" : status === "error" ? "error" : status === "skipped" ? "quiet" : "busy";
  return <Status tone={tone}>{RECORD_STATUS[status]}</Status>;
}

/* ----------------------------------------------------------------- schema */

const ROLES: Exclude<FieldRole, null>[] = ["id", "title", "text", "date", "category"];

function SchemaTab({ d, onSaved }: { d: DatasetDetail; onSaved: () => void }) {
  const [roles, setRoles] = useState<Record<string, FieldRole>>(() => Object.fromEntries(d.schema.map((f) => [f.name, f.role])));
  const [mapping, setMapping] = useState<Mapping>(d.mapping);
  const [embed, setEmbed] = useState(d.embed);
  const [saving, setSaving] = useState(false);
  const fixed = d.kind === "documents";

  const changedRoles = Object.fromEntries(Object.entries(roles).filter(([k, v]) => d.schema.find((f) => f.name === k)?.role !== v));
  const mappingChanged = JSON.stringify(mapping) !== JSON.stringify(d.mapping);
  const dirty = Object.keys(changedRoles).length > 0 || mappingChanged || embed !== d.embed;

  const save = async () => {
    setSaving(true);
    try {
      await api.datasets.update({
        id: d.id,
        ...(Object.keys(changedRoles).length ? { fieldRoles: changedRoles } : {}),
        ...(mappingChanged ? { mapping } : {}),
        ...(embed !== d.embed ? { embed } : {}),
      });
      toast(mappingChanged || embed !== d.embed ? "حُفظ التعيين، وتُعاد معالجة السجلات في الخلفية." : "حُفظت الأدوار.");
      onSaved();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setSaving(false);
    }
  };
  const fieldOpts = (pred: (f: Field) => boolean = () => true) => d.schema.filter(pred).map((f) => <option key={f.name} value={f.name}>{f.name}</option>);

  return (
    <div className="schema-tab">
      <section className="panel">
        <div className="section-head">
          <h2>الحقول</h2>
          <span className="muted small">{fixed ? "بنية ثابتة لمجموعات الملفات." : "تُستنتج البنية من الصفوف في كل مزامنة، وتبقى أدوارك."}</span>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">الحقل</th>
                <th scope="col">النوع</th>
                <th scope="col">القيم المختلفة</th>
                <th scope="col">عينات</th>
                <th scope="col">الدور</th>
              </tr>
            </thead>
            <tbody>
              {d.schema.map((f) => (
                <tr key={f.name}>
                  <td><bdi className="mono" dir="ltr">{f.name}</bdi>{f.nullable && <span className="muted small"> · قد يكون فارغًا</span>}</td>
                  <td>{FIELD_TYPE[f.type]}</td>
                  <td className="nums">{num(f.distinctCount)}</td>
                  <td className="cell-samples">{f.samples.slice(0, 3).map((s, i) => <span key={i} className="sample" dir="auto" title={s}>{s}</span>)}</td>
                  <td>
                    <select aria-label={`دور ${f.name}`} value={roles[f.name] ?? ""} onChange={(e) => setRoles({ ...roles, [f.name]: (e.target.value || null) as FieldRole })}>
                      <option value="">—</option>
                      {ROLES.map((r) => <option key={r} value={r}>{FIELD_ROLE[r]}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <h2 className="panel-title">التعيين</h2>
        <p className="muted small">يحدد أي حقل يعرّف السجل، وأيها عنوانه وتاريخه، وأي الحقول تُجمع في النص الذي يُضمَّن ويُبحث فيه.</p>
        <div className="mapping-grid">
          <label className="field"><span>المعرّف</span><select value={mapping.idField ?? ""} onChange={(e) => setMapping({ ...mapping, idField: e.target.value || null })} dir="ltr"><option value="">—</option>{fieldOpts()}</select></label>
          <label className="field"><span>العنوان</span><select value={mapping.titleField ?? ""} onChange={(e) => setMapping({ ...mapping, titleField: e.target.value || null })} dir="ltr"><option value="">—</option>{fieldOpts((f) => f.type === "string" || f.type === "text")}</select></label>
          <label className="field"><span>التاريخ</span><select value={mapping.dateField ?? ""} onChange={(e) => setMapping({ ...mapping, dateField: e.target.value || null })} dir="ltr"><option value="">—</option>{fieldOpts((f) => f.type === "date" || f.type === "number" || f.type === "string")}</select></label>
        </div>
        <fieldset className="subform">
          <legend>حقول النص</legend>
          {fixed && <p className="muted small">نص الملفات يأتي من تحليلها؛ الحقول هنا تُضاف إليه.</p>}
          <div className="check-grid">
            {d.schema.filter((f) => f.type === "string" || f.type === "text").map((f) => (
              <label key={f.name} className="check-row">
                <input
                  type="checkbox"
                  checked={mapping.textFields.includes(f.name)}
                  onChange={(e) => setMapping({ ...mapping, textFields: e.target.checked ? [...mapping.textFields, f.name] : mapping.textFields.filter((x) => x !== f.name) })}
                />
                <bdi className="mono" dir="ltr">{f.name}</bdi>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="check-row">
          <input type="checkbox" checked={embed} onChange={(e) => setEmbed(e.target.checked)} />
          <span><strong>ضمّن هذه المجموعة</strong><span className="muted small"> — يتيح البحث الدلالي والتصنيف التلقائي والروابط بالتشابه. بدونه يبقى البحث نصيًا والاستعلام بالحقول.</span></span>
        </label>
        {(mappingChanged || embed !== d.embed) && <Notice tone="warn">الحفظ يعيد معالجة {recordsCount(d.recordCount)} في الخلفية.</Notice>}
        <div className="wizard-actions">
          <Button variant="primary" disabled={!dirty} busy={saving} onClick={() => void save()}>احفظ التغييرات</Button>
          {dirty && <Button variant="quiet" onClick={() => { setRoles(Object.fromEntries(d.schema.map((f) => [f.name, f.role]))); setMapping(d.mapping); setEmbed(d.embed); }}>تراجع</Button>}
        </div>
      </section>
    </div>
  );
}

/* ---------------------------------------------------------- links, labels */

function LinksTab({ d, onChanged }: { d: DatasetDetail; onChanged: () => void }) {
  const all = useAsync(() => api.datasets.list(), []);
  const names = new Map((all.data ?? []).map((x) => [x.id, x.name] as const));
  const [suggesting, setSuggesting] = useState(false);
  const [suggestions, setSuggestions] = useState<{ name: string; description: string }[] | null>(null);
  const [suggestError, setSuggestError] = useState<unknown>(null);

  const suggest = async () => {
    setSuggesting(true);
    setSuggestError(null);
    try {
      setSuggestions((await api.labels.suggestTaxonomy(d.id)).suggestions);
    } catch (e) {
      setSuggestError(e);
    } finally {
      setSuggesting(false);
    }
  };
  const addLabel = async (s: { name: string; description: string }) => {
    try {
      await api.labels.create({ name: s.name, description: s.description });
      setSuggestions((x) => x?.filter((y) => y !== s) ?? null);
      toast(`أُضيف التصنيف «${s.name}». يُصنَّف السجل المطابق تلقائيًا.`);
      onChanged();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const reclassify = async () => {
    try {
      await api.labels.reclassify(d.id);
      toast("بدأت إعادة التصنيف في الخلفية.");
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="two-col">
      <section className="panel">
        <h2 className="panel-title">مجموعات مرتبطة</h2>
        {d.links.length === 0 ? (
          <p className="muted small">لا روابط بعد. تُحسب بعد المزامنة من تطابق الحقول والكيانات المشتركة والتشابه.</p>
        ) : (
          <ul className="link-table">
            {d.links.map((l, i) => {
              const outgoing = l.fromDatasetId === d.id;
              const other = outgoing ? l.toDatasetId : l.fromDatasetId;
              const mine = outgoing ? l.fromField : l.toField;
              const theirs = outgoing ? l.toField : l.fromField;
              return (
                <li key={l.id ?? i}>
                  <span className={`link-kind kind-${l.kind}`}>{LINK_KIND[l.kind]}</span>
                  <LinkExpr from={{ name: d.name, field: mine }} to={{ id: other, name: names.get(other) ?? other, field: theirs }} />
                  <span className="muted small">{recordsCount(l.count)} · {pct(l.score)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section className="panel">
        <div className="section-head">
          <h2>التصنيفات الغالبة</h2>
          <Link to="/labels" className="small">كل التصنيفات</Link>
        </div>
        {d.topLabels.length === 0 ? (
          <p className="muted small">لم يُصنَّف شيء في هذه المجموعة بعد.</p>
        ) : (
          <ul className="bars">
            {d.topLabels.map((l) => {
              const max = Math.max(...d.topLabels.map((x) => x.count), 1);
              return (
                <li key={l.id}>
                  <Link to={`/datasets/${d.id}?tab=records&label=${l.id}`} className="bar-row">
                    <span className="bar-name">{l.name}</span>
                    <span className="bar-track"><span style={{ inlineSize: `${(l.count / max) * 100}%` }} /></span>
                    <span className="bar-value">{num(l.count)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        <div className="dialog-actions">
          <Button icon="sparkle" busy={suggesting} onClick={() => void suggest()}>اقترح تصنيفات من العينات</Button>
          <Button variant="quiet" icon="refresh" onClick={() => void reclassify()}>أعد التصنيف</Button>
        </div>
        {suggestError ? (
          (suggestError as { code?: string }).code === "unavailable" ? (
            <Notice tone="warn">نموذج اللغة المحلي غير متاح، فلا اقتراحات الآن. أنشئ التصنيفات يدويًا من صفحة التصنيفات.</Notice>
          ) : (
            <ErrorNote error={suggestError} onRetry={() => void suggest()} />
          )
        ) : null}
        {suggestions && (
          suggestions.length === 0 ? <p className="muted small">لا اقتراحات جديدة.</p> : (
            <ul className="suggest-list">
              {suggestions.map((s) => (
                <li key={s.name}>
                  <div><strong>{s.name}</strong><p className="muted small">{s.description}</p></div>
                  <Button size="sm" icon="plus" onClick={() => void addLabel(s)}>أضفه</Button>
                  <IconButton icon="x" label={`تجاهل ${s.name}`} onClick={() => setSuggestions(suggestions.filter((x) => x !== s))} />
                </li>
              ))}
            </ul>
          )
        )}
      </section>
    </div>
  );
}

function EditDialog({ d, open, onClose, onSaved }: { d: DatasetDetail; open: boolean; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(d.name);
  const [desc, setDesc] = useState(d.description ?? "");
  useEffect(() => {
    if (open) {
      setName(d.name);
      setDesc(d.description ?? "");
    }
  }, [open, d.name, d.description]);
  const save = async () => {
    try {
      await api.datasets.update({ id: d.id, name: name.trim() || d.name, description: desc.trim() || null });
      toast("حُفظ.");
      onSaved();
      onClose();
    } catch (e) {
      toast(errorText(e));
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title="اسم المجموعة ووصفها">
      <label className="field"><span>الاسم</span><input value={name} onChange={(e) => setName(e.target.value)} dir="auto" /></label>
      <label className="field">
        <span>الوصف</span>
        <textarea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} dir="auto" />
        <small className="muted">يقرؤه الوكلاء في describe_lake ليفهموا ما في المجموعة. جملة أو جملتان تكفي.</small>
      </label>
      <div className="dialog-actions">
        <Button variant="primary" onClick={() => void save()}>احفظ</Button>
        <Button variant="quiet" onClick={onClose}>إلغاء</Button>
      </div>
    </Dialog>
  );
}
