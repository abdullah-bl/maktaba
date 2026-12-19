/* /labels — taxonomy editor, suggestions to review, "suggest taxonomy" per dataset. */
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { errorText, num, pct } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { Label, RecordDetail } from "../lib/types";
import { Button, Confirm, Dialog, Empty, ErrorNote, IconButton, Notice, Placeholder, Status, toast } from "../components/ui";

export function LabelsPage() {
  useDocumentTitle("التصنيفات");
  const { query } = useRoute();
  const selected = query.get("label");
  const labels = useAsync(() => api.labels.list(), []);
  const [editing, setEditing] = useState<Label | "new" | null>(null);
  const [removing, setRemoving] = useState<Label | null>(null);

  const tree = useMemo(() => {
    const list = labels.data ?? [];
    const roots = list.filter((l) => !l.parentId || !list.some((p) => p.id === l.parentId));
    const kids = (id: string) => list.filter((l) => l.parentId === id);
    const out: { l: Label; depth: number }[] = [];
    const walk = (l: Label, depth: number) => {
      out.push({ l, depth });
      kids(l.id).forEach((k) => walk(k, depth + 1));
    };
    roots.forEach((r) => walk(r, 0));
    return out;
  }, [labels.data]);
  const pending = (labels.data ?? []).reduce((n, l) => n + l.suggestedCount, 0);

  const remove = async (l: Label) => {
    try {
      await api.labels.remove(l.id);
      toast(`حُذف التصنيف «${l.name}».`);
      if (selected === l.id) navigate("/labels", { replace: true });
      labels.reload();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const reclassifyAll = async () => {
    try {
      await api.labels.reclassify();
      toast("بدأت إعادة تصنيف كل المجموعات في الخلفية.");
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>التصنيفات</h1>
          <p className="muted">شجرة تصنيف تحددها، وتقترح المكتبة لكل سجل ما يقاربها بالتضمين. تقبل الاقتراح أو ترفضه.</p>
        </div>
        <div className="head-actions">
          <Button variant="primary" icon="plus" onClick={() => setEditing("new")}>أنشئ تصنيفًا</Button>
          <Button variant="quiet" icon="refresh" onClick={() => void reclassifyAll()}>أعد تصنيف الكل</Button>
        </div>
      </header>
      {pending > 0 && <Notice>{num(pending)} اقتراحًا ينتظر المراجعة. اختر تصنيفًا لترى سجلاته المقترحة.</Notice>}

      {labels.error && !labels.data ? (
        <ErrorNote error={labels.error} onRetry={labels.reload} />
      ) : !labels.data ? (
        <Placeholder lines={8} block />
      ) : (
        <div className="labels-layout">
          <section className="panel" aria-labelledby="tax-title">
            <h2 id="tax-title" className="panel-title">الشجرة</h2>
            {tree.length === 0 ? (
              <Empty title="لا تصنيفات بعد." action={<Button icon="plus" onClick={() => setEditing("new")}>أنشئ أول تصنيف</Button>}>
                أو اطلب اقتراحات من عينات مجموعة بيانات في القسم المجاور.
              </Empty>
            ) : (
              <ul className="tax-list">
                {tree.map(({ l, depth }) => (
                  <li key={l.id} style={{ paddingInlineStart: depth * 20 }} className={selected === l.id ? "is-selected" : undefined}>
                    <Link to={`/labels?label=${l.id}`} className="tax-name" aria-current={selected === l.id ? "true" : undefined}>
                      {depth > 0 && <span className="tax-branch" aria-hidden="true">└</span>}
                      <strong>{l.name}</strong>
                      {l.origin === "auto" && <span className="tag">مقترح آليًا</span>}
                    </Link>
                    <span className="tax-counts small">
                      <span>{num(l.acceptedCount)} مقبول</span>
                      {l.suggestedCount > 0 && <Status tone="warn" title="مقترح ينتظر المراجعة">{num(l.suggestedCount)} مقترح</Status>}
                    </span>
                    <IconButton icon="edit" label={`عدّل ${l.name}`} onClick={() => setEditing(l)} />
                    <IconButton icon="trash" label={`احذف ${l.name}`} onClick={() => setRemoving(l)} />
                    {l.description && <p className="muted small tax-desc">{l.description}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <div className="labels-side">
            {selected && labels.data.some((l) => l.id === selected) ? (
              <LabelRecords label={labels.data.find((l) => l.id === selected)!} onChanged={labels.reload} />
            ) : null}
            <SuggestTaxonomy existing={labels.data} onAdded={labels.reload} />
          </div>
        </div>
      )}

      <LabelDialog value={editing} labels={labels.data ?? []} onClose={() => setEditing(null)} onSaved={labels.reload} />
      <Confirm
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`حذف «${removing?.name ?? ""}»؟`}
        body="يُزال التصنيف وكل ما أُسند منه إلى السجلات، مقبولًا كان أو مقترحًا. السجلات نفسها تبقى."
        action="احذف التصنيف"
        onConfirm={() => removing && void remove(removing)}
      />
    </div>
  );
}

/** Records carrying a label, gathered per dataset; suggested ones can be accepted or rejected here. */
function LabelRecords({ label, onChanged }: { label: Label; onChanged: () => void }) {
  const [tick, setTick] = useState(0);
  const data = useAsync(async () => {
    const ds = await api.datasets.list();
    const pages = await Promise.all(ds.map((d) => api.datasets.records({ id: d.id, where: { labelId: label.id }, limit: 25 }).then((r) => r.items)));
    const ids = pages.flat().slice(0, 40).map((r) => r.id);
    const details = await Promise.all(ids.map((id) => api.records.get(id)));
    return details;
  }, [label.id, tick]);

  const review = async (id: string, accept: boolean) => {
    try {
      await api.labels.review(id, accept);
      setTick((t) => t + 1);
      onChanged();
    } catch (e) {
      toast(errorText(e));
    }
  };

  const rows = (data.data ?? [])
    .map((r) => ({ r, rl: r.labels.find((x) => x.labelId === label.id) }))
    .filter((x): x is { r: RecordDetail; rl: NonNullable<typeof x.rl> } => !!x.rl && x.rl.status !== "rejected")
    .sort((a, b) => (a.rl.status === b.rl.status ? b.rl.score - a.rl.score : a.rl.status === "suggested" ? -1 : 1));

  return (
    <section className="panel" aria-labelledby="lr-title">
      <div className="section-head">
        <h2 id="lr-title">سجلات «{label.name}»</h2>
        <Link to="/labels" className="small">أغلق</Link>
      </div>
      {label.description && <p className="muted small">{label.description}</p>}
      {data.error ? (
        <ErrorNote error={data.error} onRetry={data.reload} />
      ) : !data.data ? (
        <Placeholder lines={5} />
      ) : rows.length === 0 ? (
        <p className="muted small">لا سجلات بهذا التصنيف بعد.</p>
      ) : (
        <ul className="rl-list">
          {rows.map(({ r, rl }) => (
            <li key={rl.id} className={rl.status === "suggested" ? "is-suggested" : undefined}>
              <span className="rl-name">
                <Link to={`/records/${r.id}`} dir="auto">{r.title || "بلا عنوان"}</Link>
                <span className="muted small"><bdi>{r.datasetName}</bdi> · {rl.status === "suggested" ? `مقترح ${pct(rl.score)}` : rl.origin === "user" ? "يدوي" : `مقبول ${pct(rl.score)}`}</span>
              </span>
              {rl.status === "suggested" && (
                <span className="rl-actions">
                  <Button size="sm" icon="check" onClick={() => void review(rl.id, true)}>اقبل</Button>
                  <Button size="sm" variant="quiet" icon="x" onClick={() => void review(rl.id, false)}>ارفض</Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SuggestTaxonomy({ existing, onAdded }: { existing: Label[]; onAdded: () => void }) {
  const ds = useAsync(() => api.datasets.list(), []);
  const [datasetId, setDatasetId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [items, setItems] = useState<{ name: string; description: string }[] | null>(null);
  useEffect(() => {
    if (!datasetId && ds.data?.[0]) setDatasetId(ds.data[0].id);
  }, [ds.data, datasetId]);

  const run = async () => {
    if (!datasetId) return;
    setBusy(true);
    setError(null);
    setItems(null);
    try {
      const r = await api.labels.suggestTaxonomy(datasetId);
      setItems(r.suggestions.filter((s) => !existing.some((l) => l.name === s.name)));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const add = async (s: { name: string; description: string }) => {
    try {
      await api.labels.create({ name: s.name, description: s.description });
      setItems((x) => x?.filter((y) => y !== s) ?? null);
      toast(`أُضيف «${s.name}».`);
      onAdded();
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <section className="panel" aria-labelledby="sug-title">
      <h2 id="sug-title" className="panel-title">اقترح تصنيفات من مجموعة</h2>
      <p className="muted small">يقرأ نموذج اللغة المحلي عينات من المجموعة ويقترح تصنيفات بوصفها. لا يُضاف شيء حتى تختاره.</p>
      {ds.data && ds.data.length === 0 ? (
        <p className="muted small">أضف مصدرًا أولًا.</p>
      ) : (
        <div className="assign-row">
          <select aria-label="مجموعة البيانات" value={datasetId} onChange={(e) => setDatasetId(e.target.value)}>
            {ds.data?.map((d) => <option key={d.id} value={d.id}>{d.name} — {d.sourceName}</option>)}
          </select>
          <Button icon="sparkle" busy={busy} disabled={!datasetId} onClick={() => void run()}>اقترح</Button>
        </div>
      )}
      {error ? (
        (error as { code?: string }).code === "unavailable" ? (
          <Notice tone="warn">نموذج اللغة المحلي غير متاح. اضبطه من الإعدادات، أو أنشئ التصنيفات يدويًا.</Notice>
        ) : (
          <ErrorNote error={error} onRetry={() => void run()} />
        )
      ) : null}
      {items && (items.length === 0 ? <p className="muted small">لا اقتراحات جديدة لهذه المجموعة.</p> : (
        <ul className="suggest-list">
          {items.map((s) => (
            <li key={s.name}>
              <div><strong>{s.name}</strong><p className="muted small">{s.description}</p></div>
              <Button size="sm" icon="plus" onClick={() => void add(s)}>أضفه</Button>
              <IconButton icon="x" label={`تجاهل ${s.name}`} onClick={() => setItems(items.filter((x) => x !== s))} />
            </li>
          ))}
        </ul>
      ))}
    </section>
  );
}

function LabelDialog({ value, labels, onClose, onSaved }: { value: Label | "new" | null; labels: Label[]; onClose: () => void; onSaved: () => void }) {
  const editing = value && value !== "new" ? value : null;
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setName(editing?.name ?? "");
    setParentId(editing?.parentId ?? "");
    setDescription(editing?.description ?? "");
  }, [value, editing]);

  const save = async () => {
    if (!name.trim()) return toast("اكتب اسم التصنيف.");
    setBusy(true);
    try {
      if (editing) await api.labels.update({ id: editing.id, name: name.trim(), parentId: parentId || null, description: description.trim() || null });
      else await api.labels.create({ name: name.trim(), parentId: parentId || null, description: description.trim() || null });
      toast(editing ? "حُفظ التصنيف." : "أُنشئ التصنيف. تُقترح سجلاته تلقائيًا بعد قليل.");
      onSaved();
      onClose();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={value !== null} onClose={onClose} title={editing ? `عدّل «${editing.name}»` : "تصنيف جديد"}>
      <label className="field"><span>الاسم</span><input value={name} onChange={(e) => setName(e.target.value)} dir="auto" autoFocus /></label>
      <label className="field">
        <span>يتفرّع من</span>
        <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
          <option value="">— بلا أصل —</option>
          {labels.filter((l) => l.id !== editing?.id).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </label>
      <label className="field">
        <span>الوصف</span>
        <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} dir="auto" />
        <small className="muted">يُضمَّن الاسم مع الوصف ويُقارن بالسجلات، فالوصف الواضح يحسّن الاقتراحات.</small>
      </label>
      <div className="dialog-actions">
        <Button variant="primary" busy={busy} onClick={() => void save()}>{editing ? "احفظ" : "أنشئ"}</Button>
        <Button variant="quiet" onClick={onClose}>إلغاء</Button>
      </div>
    </Dialog>
  );
}

