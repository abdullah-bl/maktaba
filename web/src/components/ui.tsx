/* The one component family: buttons, chips, notices, dialogs, icons (UI_SPEC §8 "one system"). */
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { errorText } from "../lib/format";

/* ------------------------------------------------------------------ icons */

const PATHS: Record<string, string> = {
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm9 16-4.35-4.35",
  home: "M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z",
  library: "M5 4h3v16H5zM10 4h3v16h-3zM15.2 4.6l2.9-.8 3.9 15.5-2.9.8z",
  chat: "M4 5h16v11H9l-5 4z",
  report: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
  graph: "M6 6m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0M18 7m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0M12 18m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7.7 7.3l3.2 9M16.3 8.4l-3.2 7.9M8 6.3l8 .5",
  history: "M12 7v5l3 2M3.5 12a8.5 8.5 0 1 0 2.5-6M3 4v4h4",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM19.4 13.5l1.6 1-2 3.4-1.8-.7a7 7 0 0 1-1.7 1L15.2 20h-4l-.3-1.8a7 7 0 0 1-1.7-1l-1.8.7-2-3.4 1.6-1a7 7 0 0 1 0-2l-1.6-1 2-3.4 1.8.7a7 7 0 0 1 1.7-1L11.2 4h4l.3 1.8a7 7 0 0 1 1.7 1l1.8-.7 2 3.4-1.6 1a7 7 0 0 1 0 2Z",
  plus: "M12 5v14M5 12h14",
  upload: "M12 16V4M7 9l5-5 5 5M5 20h14",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  note: "M5 4h14v12l-4 4H5zM15 20v-4h4M8 9h8M8 13h5",
  folder: "M3 6h6l2 2h10v11H3z",
  x: "M6 6l12 12M18 6 6 18",
  back: "M14 6l-6 6 6 6",
  forward: "M10 6l6 6-6 6",
  down: "M6 9l6 6 6-6",
  stop: "M7 7h10v10H7z",
  send: "M20 12 4 5l3 7-3 7zM7 12h13",
  download: "M12 4v12M7 11l5 5 5-5M5 20h14",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  menu: "M4 7h16M4 12h16M4 17h16",
  check: "M5 12.5l4.5 4.5L19 7",
  alert: "M12 4 2.8 20h18.4zM12 10v4M12 17.2v.3",
  sidebar: "M4 5h16v14H4zM15 5v14",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 8 0 0 1 16 0",
  sparkle: "M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6",
  doc: "M7 3h7l5 5v13H7zM14 3v5h5",
  thumbUp: "M7 11v9H4v-9zM7 11l4-7c1.5 0 2.5 1 2 3l-.7 3H19a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 17.8 20H7",
  thumbDown: "M7 13V4H4v9zM7 13l4 7c1.5 0 2.5-1 2-3l-.7-3H19a2 2 0 0 0 2-2.3l-1.2-6A2 2 0 0 0 17.8 4H7",
  copy: "M8 8h11v12H8zM5 16V4h11",
  map: "M9 4 3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14",
  db: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3ZM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  api: "M8 6 3 12l5 6M16 6l5 6-5 6M14 4l-4 16",
  source: "M4 5h16v5H4zM4 14h16v5H4zM7 7.5h.01M7 16.5h.01",
  table: "M4 5h16v14H4zM4 10h16M4 15h16M10 5v14",
  tag: "M3 12V4h8l10 10-8 8zM7.5 8.5h.01",
  agent: "M8 3h8M12 3v3M5 8h14v10H5zM9 12h.01M15 12h.01M9 15.5h6M3 11v4M21 11v4",
  play: "M7 4v16l13-8z",
  pause: "M7 5h4v14H7zM13 5h4v14h-4z",
  clock: "M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z",
  filter: "M4 5h16l-6 8v6l-4-2v-4z",
  sort: "M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4",
  edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  key: "M14 10a4 4 0 1 0-3.5 4L12 15.5V18h2.5v2.5H17V18l-2.5-2.5A4 4 0 0 0 14 10ZM9 9h.01",
};
/** Icons that point somewhere get mirrored in RTL (UI_SPEC §4.3); the rest never do. */
const DIRECTIONAL = new Set(["back", "forward", "send"]);

export function Icon({ name, size = 18, label }: { name: string; size?: number; label?: string }) {
  return (
    <svg
      className={DIRECTIONAL.has(name) ? "icon icon-dir" : "icon"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d={PATHS[name] ?? ""} />
    </svg>
  );
}

/* ---------------------------------------------------------------- buttons */

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "quiet" | "danger";
  size?: "sm" | "md";
  icon?: string;
  busy?: boolean;
};
export function Button({ variant = "secondary", size = "md", icon, busy, children, className, disabled, ...rest }: BtnProps) {
  return (
    <button type="button" className={`btn btn-${variant} btn-${size} ${className ?? ""}`} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy ? <Spinner /> : icon ? <Icon name={icon} size={size === "sm" ? 16 : 18} /> : null}
      {children}
    </button>
  );
}

export function IconButton({ icon, label, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string }) {
  return (
    <button type="button" className="icon-btn" aria-label={label} title={label} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

export function Chip({ active, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button type="button" className={`chip${active ? " is-active" : ""}`} aria-pressed={active} {...rest}>
      {children}
    </button>
  );
}

export const Spinner = () => <span className="spinner" aria-hidden="true" />;

/* ------------------------------------------------------- status and notices */

/** A status pill: tone carries meaning only (ok green, busy amber + pulse, warn amber, error red, quiet neutral). */
export function Status({ tone, children, title }: { tone: "ok" | "busy" | "warn" | "error" | "quiet"; children: ReactNode; title?: string }) {
  return (
    <span className={`status status-${tone}`} title={title}>
      {tone === "busy" && <span className="pulse-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

/** Copies text to the clipboard, with a visible "copied" state. */
export function CopyButton({ text, label = "انسخ" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = document.createElement("textarea");
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    setDone(true);
    window.setTimeout(() => setDone(false), 1800);
  };
  return (
    <Button size="sm" variant="secondary" icon={done ? "check" : "copy"} onClick={() => void copy()} aria-live="polite">
      {done ? "نُسخ" : label}
    </Button>
  );
}

/** A command line set LTR in mono, with a copy button. */
export function CodeLine({ code, label }: { code: string; label?: string }) {
  return (
    <div className="code-line">
      <code dir="ltr">{code}</code>
      <CopyButton text={code} label={label} />
    </div>
  );
}

/** A thin proportion bar (embedding coverage, score). */
export function Meter({ value, tone = "ok", label }: { value: number; tone?: "ok" | "busy" | "error"; label?: string }) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <span className={`meter meter-${tone}`} role="img" aria-label={label}>
      <span style={{ inlineSize: `${v * 100}%` }} />
    </span>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: readonly (readonly [T, string])[]; value: T; onChange: (t: T) => void; label: string }) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map(([k, l]) => (
        <button key={k} type="button" role="tab" aria-selected={value === k} className={`tab${value === k ? " is-active" : ""}`} onClick={() => onChange(k)}>
          {l}
        </button>
      ))}
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="notice notice-error" role="alert">
      <Icon name="alert" />
      <span>{errorText(error)}</span>
      {onRetry && (
        <Button size="sm" variant="quiet" icon="refresh" onClick={onRetry}>
          إعادة المحاولة
        </Button>
      )}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn"; children: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`} role="status">
      <Icon name="alert" />
      <span>{children}</span>
    </div>
  );
}

/** Placeholder lines that keep the page's structure while data loads (no shimmer). */
export function Placeholder({ lines = 3, block }: { lines?: number; block?: boolean }) {
  return (
    <div className={block ? "ph ph-block" : "ph"} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="ph-line" style={{ inlineSize: `${92 - ((i * 17) % 40)}%` }} />
      ))}
    </div>
  );
}

/* --------------------------------------------------------------- snippets */

/** Text with marker-pen highlights at the given character ranges. */
export function Highlighted({ text, ranges }: { text: string; ranges: [number, number][] }) {
  const parts: ReactNode[] = [];
  let at = 0;
  [...ranges].sort((a, b) => a[0] - b[0]).forEach(([s, e], i) => {
    if (s < at) return;
    if (s > at) parts.push(text.slice(at, s));
    parts.push(<mark key={i}>{text.slice(s, e)}</mark>);
    at = e;
  });
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/* ----------------------------------------------------------------- dialog */

export function Dialog({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`dialog${wide ? " dialog-wide" : ""}`}
      aria-labelledby={id}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className="dialog-inner">
          <header className="dialog-head">
            <h2 id={id}>{title}</h2>
            <IconButton icon="x" label="إغلاق" onClick={onClose} />
          </header>
          {children}
        </div>
      )}
    </dialog>
  );
}

/** Confirmation for destructive actions (UI_SPEC §7). */
export function Confirm({ open, title, body, action, onConfirm, onClose }: { open: boolean; title: string; body: string; action: string; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <p className="dialog-text">{body}</p>
      <div className="dialog-actions">
        <Button variant="danger" onClick={() => { onConfirm(); onClose(); }}>{action}</Button>
        <Button variant="quiet" onClick={onClose}>إلغاء</Button>
      </div>
    </Dialog>
  );
}

/** Small toast for "done" feedback; one at a time. */
let toastSet: ((m: string | null) => void) | null = null;
export function toast(message: string) {
  toastSet?.(message);
}
export function ToastHost() {
  const [msg, setMsg] = useState<string | null>(null);
  toastSet = setMsg;
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(() => setMsg(null), 3200);
    return () => window.clearTimeout(t);
  }, [msg, setMsg]);
  return (
    <div className="toast-host" aria-live="polite">
      {msg && <div className="toast">{msg}</div>}
    </div>
  );
}
