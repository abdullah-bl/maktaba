/* Adding documents: file upload (with a progress list), a link, or a pasted note. */
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { api } from "../lib/api";
import { errorText, STATUS_LABEL } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { Link, navigate } from "../lib/router";
import type { DocStatus } from "../lib/types";
import { Button, Dialog, Icon, IconButton } from "./ui";

/* ------------------------------------------------------------ upload store */

type Upload = { key: string; name: string; file: File; progress: number; docId: string | null; status: DocStatus | "uploading"; error: string | null };
let uploads: Upload[] = [];
const subs = new Set<() => void>();
const emit = () => { uploads = [...uploads]; subs.forEach((s) => s()); };
const patch = (key: string, p: Partial<Upload>) => {
  const u = uploads.find((x) => x.key === key);
  if (u) Object.assign(u, p);
  emit();
};

async function runUpload(u: Upload, collectionId?: string | null) {
  try {
    patch(u.key, { status: "uploading", error: null, progress: 0 });
    const { id } = await api.documents.upload(u.file, { collectionId: collectionId ?? undefined }, (f) => patch(u.key, { progress: f }));
    patch(u.key, { docId: id, status: "queued" });
    // follow the pipeline until it settles
    for (;;) {
      await new Promise((r) => setTimeout(r, 1200));
      const d = await api.documents.get(id);
      patch(u.key, { status: d.status, error: d.error });
      if (d.status === "ready" || d.status === "error") break;
    }
  } catch (e) {
    patch(u.key, { status: "error", error: errorText(e) });
  }
}

export function addFiles(files: FileList | File[], collectionId?: string | null) {
  for (const file of Array.from(files)) {
    const u: Upload = { key: `${Date.now()}-${Math.random()}`, name: file.name, file, progress: 0, docId: null, status: "uploading", error: null };
    uploads.push(u);
    emit();
    void runUpload(u, collectionId);
  }
}

/** Changes whenever an upload gets its document id or a new status: lists reload on it. */
export function useUploadsVersion(): string {
  const list = useSyncExternalStore((s) => { subs.add(s); return () => subs.delete(s); }, () => uploads);
  return list.map((u) => `${u.docId ?? ""}:${u.status === "uploading" ? "" : u.status}`).join("|");
}

export function UploadList() {
  const list = useSyncExternalStore((s) => { subs.add(s); return () => subs.delete(s); }, () => uploads);
  if (!list.length) return null;
  const done = list.every((u) => u.status === "ready" || u.status === "error");
  return (
    <aside className="uploads" aria-label="الملفات المرفوعة" aria-live="polite">
      <header>
        <strong>{done ? "اكتملت الإضافة" : "جارٍ إضافة الملفات"}</strong>
        {done && <IconButton icon="x" label="إخفاء القائمة" onClick={() => { uploads = []; emit(); }} />}
      </header>
      <ul>
        {list.map((u) => (
          <li key={u.key} className={u.status === "error" ? "is-error" : u.status === "ready" ? "is-ready" : ""}>
            <bdi className="upload-name" title={u.name}>{u.name}</bdi>
            <span className="upload-state">
              {u.status === "uploading" ? `رفع ${Math.round(u.progress * 100)}٪` : u.status === "error" ? "تعذّر" : STATUS_LABEL[u.status]}
            </span>
            {u.status === "uploading" && <span className="bar"><span style={{ inlineSize: `${u.progress * 100}%` }} /></span>}
            {u.status === "error" && (
              <>
                <span className="upload-error">{u.error}</span>
                <button type="button" className="link-btn" onClick={() => (u.docId ? void api.documents.retry(u.docId).then(() => runUpload(u)) : void runUpload(u))}>إعادة المحاولة</button>
              </>
            )}
            {u.status === "ready" && u.docId && <Link to={`/doc/${u.docId}`} className="link-btn">فتح</Link>}
          </li>
        ))}
      </ul>
    </aside>
  );
}

/* --------------------------------------------------------------- add menu */

export function AddMenu({ label = "أضف", variant = "primary" }: { label?: string; variant?: "primary" | "secondary" }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<"url" | "note" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <div className="add-menu" ref={wrap}>
      <Button variant={variant} icon="plus" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</Button>
      {open && (
        <div className="menu" role="menu" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
          <button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); fileRef.current?.click(); }}><Icon name="upload" /> ملف</button>
          <button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); setDialog("url"); }}><Icon name="link" /> رابط</button>
          <button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); setDialog("note"); }}><Icon name="note" /> ملاحظة</button>
        </div>
      )}
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ""; }} />
      <AddUrlDialog open={dialog === "url"} onClose={() => setDialog(null)} />
      <AddNoteDialog open={dialog === "note"} onClose={() => setDialog(null)} />
    </div>
  );
}

export function QuickAdd() {
  const [dialog, setDialog] = useState<"url" | "note" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="quick-add">
      <Button icon="upload" onClick={() => fileRef.current?.click()}>رفع ملف</Button>
      <Button icon="link" onClick={() => setDialog("url")}>رابط</Button>
      <Button icon="note" onClick={() => setDialog("note")}>ملاحظة</Button>
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ""; }} />
      <AddUrlDialog open={dialog === "url"} onClose={() => setDialog(null)} />
      <AddNoteDialog open={dialog === "note"} onClose={() => setDialog(null)} />
    </div>
  );
}

function CollectionSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const cols = useAsync(() => api.collections.list(), []);
  return (
    <label className="field">
      <span>المجموعة</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">بدون مجموعة</option>
        {cols.data?.items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>
  );
}

function AddForm({ onSubmit, children, submit }: { onSubmit: () => Promise<void>; children: ReactNode; submit: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="form"
      onSubmit={async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try { await onSubmit(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
      }}
    >
      {children}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><Button type="submit" variant="primary" busy={busy}>{submit}</Button></div>
    </form>
  );
}

function AddUrlDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [col, setCol] = useState("");
  return (
    <Dialog open={open} onClose={onClose} title="أضف رابطًا">
      <AddForm submit="أضف الرابط" onSubmit={async () => { const { id } = await api.documents.addUrl({ url, collectionId: col || null }); onClose(); setUrl(""); navigate(`/doc/${id}`); }}>
        <label className="field">
          <span>الرابط</span>
          <input type="url" dir="ltr" required placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} autoFocus />
        </label>
        <CollectionSelect value={col} onChange={setCol} />
      </AddForm>
    </Dialog>
  );
}

function AddNoteDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [col, setCol] = useState("");
  return (
    <Dialog open={open} onClose={onClose} title="أضف ملاحظة" wide>
      <AddForm submit="احفظ الملاحظة" onSubmit={async () => { const { id } = await api.documents.addText({ title, text, collectionId: col || null }); onClose(); setTitle(""); setText(""); navigate(`/doc/${id}`); }}>
        <label className="field">
          <span>العنوان</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>النص</span>
          <textarea rows={9} required value={text} onChange={(e) => setText(e.target.value)} dir="auto" />
        </label>
        <CollectionSelect value={col} onChange={setCol} />
      </AddForm>
    </Dialog>
  );
}

/** Whole-area drop target with an overlay (UI_SPEC §6.4). */
export function DropZone({ children, className }: { children: ReactNode; className?: string }) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  return (
    <div
      className={`${className ?? ""} dropzone${over ? " is-over" : ""}`}
      onDragEnter={(e) => { if (e.dataTransfer.types.includes("Files")) { depth.current++; setOver(true); } }}
      onDragLeave={() => { depth.current = Math.max(0, depth.current - 1); if (!depth.current) setOver(false); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={(e) => { e.preventDefault(); depth.current = 0; setOver(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }}
    >
      {children}
      {over && <div className="drop-overlay" aria-hidden="true">أفلت لإضافة الملفات</div>}
    </div>
  );
}
