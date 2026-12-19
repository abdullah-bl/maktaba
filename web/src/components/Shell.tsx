/* Shell: right sidebar (RTL inline-start), off-canvas under 768 px, and the ⌘K palette. No accounts (CONTRACT §0). */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { SOURCE_KIND } from "../lib/format";
import { useAsync, useMedia } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import { Icon, IconButton } from "./ui";

const NAV = [
  { to: "/", label: "خريطة البيانات", icon: "map", match: (p: string) => p === "/" },
  { to: "/sources", label: "المصادر", icon: "source", match: (p: string) => p.startsWith("/sources") || p.startsWith("/datasets") || p.startsWith("/records") },
  { to: "/explore", label: "استكشاف", icon: "search", match: (p: string) => p.startsWith("/explore") },
  { to: "/labels", label: "التصنيفات", icon: "tag", match: (p: string) => p.startsWith("/labels") },
  { to: "/agents", label: "الوكلاء (MCP)", icon: "agent", match: (p: string) => p.startsWith("/agents") },
];

const PaletteContext = createContext<() => void>(() => {});
export const useOpenPalette = () => useContext(PaletteContext);

export function Shell({ children }: { children: ReactNode }) {
  const route = useRoute();
  const small = useMedia("(max-width: 767px)");
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("maktaba.sidebar") === "collapsed");
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);

  useEffect(() => setDrawer(false), [route.path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem("maktaba.sidebar", next ? "collapsed" : "open");
  };
  const isCollapsed = collapsed && !small;

  return (
    <PaletteContext.Provider value={() => setPalette(true)}>
      <a className="skip-link" href="#main">تجاوز إلى المحتوى</a>
      <div className={`shell${isCollapsed ? " is-collapsed" : ""}`}>
        {small && (
          <header className="topbar">
            <IconButton icon="menu" label="القائمة" onClick={() => setDrawer(true)} aria-expanded={drawer} />
            <Link to="/" className="brand brand-small">مكتبة</Link>
            <IconButton icon="search" label="بحث" onClick={() => setPalette(true)} />
          </header>
        )}
        {small && drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
        <nav className={`sidebar${small ? " sidebar-drawer" : ""}${drawer ? " is-open" : ""}`} aria-label="التنقل الرئيسي">
          <div className="sidebar-head">
            <Link to="/" className="brand">{isCollapsed ? "م" : "مكتبة"}</Link>
            {!small && <IconButton icon="sidebar" label={isCollapsed ? "توسيع الشريط" : "طي الشريط"} onClick={toggle} />}
            {small && <IconButton icon="x" label="إغلاق القائمة" onClick={() => setDrawer(false)} />}
          </div>
          {!isCollapsed && <p className="brand-note">مخزن بيانات محلي للوكلاء</p>}
          <button type="button" className="nav-search" onClick={() => setPalette(true)} title="بحث (Ctrl+K)">
            <Icon name="search" />
            {!isCollapsed && (
              <>
                <span>ابحث في البيانات</span>
                <kbd dir="ltr">⌘K</kbd>
              </>
            )}
          </button>
          <ul className="nav-list">
            {NAV.map((n) => {
              const active = n.match(route.path);
              return (
                <li key={n.to}>
                  <Link to={n.to} className={`nav-item${active ? " is-active" : ""}`} aria-current={active ? "page" : undefined} title={isCollapsed ? n.label : undefined}>
                    <Icon name={n.icon} />
                    {!isCollapsed && <span>{n.label}</span>}
                  </Link>
                </li>
              );
            })}
          </ul>
          <SidebarFoot collapsed={isCollapsed} active={route.path.startsWith("/settings")} />
        </nav>
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
      <Palette open={palette} onClose={() => setPalette(false)} />
    </PaletteContext.Provider>
  );
}

function SidebarFoot({ collapsed, active }: { collapsed: boolean; active: boolean }) {
  const status = useAsync(() => api.system.status(), [], { pollMs: 20_000 });
  const s = status.data;
  const down = !!status.error;
  const ok = !!s?.worker.ok;
  const syncing = (s?.queues.sync.running ?? 0) > 0;
  const tip = down
    ? "الخادم المحلي لا يستجيب"
    : !s
      ? "حالة الخدمات غير معروفة"
      : !s.worker.ok
        ? "خدمة النماذج متوقفة — البحث نصي فقط"
        : syncing
          ? "مزامنة جارية"
          : "الخدمات تعمل";
  return (
    <div className="sidebar-foot">
      <span className={`health-dot ${down ? "is-error" : s ? (ok ? "is-ok" : "is-warn") : ""}`} role="img" aria-label={tip} title={tip} />
      {!collapsed && <span className="health-label">{down ? "الخادم متوقف" : !s ? "…" : syncing ? "مزامنة جارية" : ok ? "الخدمات تعمل" : "البحث نصي فقط"}</span>}
      <Link to="/settings" className={`icon-btn${active ? " is-active" : ""}`} aria-label="الإعدادات" title="الإعدادات" aria-current={active ? "page" : undefined}>
        <Icon name="settings" />
      </Link>
    </div>
  );
}

/* ---------------------------------------------------------------- palette */

/** ⌘K: jump to a dataset or source by name, or run a search in /explore. */
function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(-1);
  const data = useAsync(() => (open ? api.lake.overview() : Promise.resolve(null)), [open]);

  const items = useMemo(() => {
    const o = data.data;
    if (!o) return [];
    const needle = q.trim().toLowerCase();
    const all = [
      ...o.datasets.map((d) => ({ key: `d-${d.id}`, to: `/datasets/${d.id}`, icon: d.kind === "documents" ? "doc" : "table", label: d.name, hint: d.sourceName })),
      ...o.sources.map((s) => ({ key: `s-${s.id}`, to: `/sources/${s.id}`, icon: "source", label: s.name, hint: SOURCE_KIND[s.kind] })),
    ];
    return (needle ? all.filter((i) => i.label.toLowerCase().includes(needle) || i.hint.toLowerCase().includes(needle)) : all).slice(0, 8);
  }, [data.data, q]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      setQ("");
      setSel(-1);
    }
    if (!open && d.open) d.close();
  }, [open]);

  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  const search = () => q.trim() && go(`/explore?q=${encodeURIComponent(q.trim())}`);

  return (
    <dialog ref={ref} className="palette" aria-label="بحث سريع" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}>
      {open && (
        <div className="palette-inner">
          <div className="palette-field">
            <Icon name="search" size={22} />
            <input
              autoFocus
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setSel(-1);
              }}
              placeholder="ابحث في البيانات، أو اكتب اسم مجموعة…"
              aria-label="البحث"
              aria-controls="palette-list"
              aria-activedescendant={sel >= -1 ? `pal-${sel}` : undefined}
              dir="auto"
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(-1, s - 1)); }
                else if (e.key === "Enter") { e.preventDefault(); if (sel >= 0 && items[sel]) go(items[sel].to); else search(); }
              }}
            />
            <kbd dir="ltr">Esc</kbd>
          </div>
          <ul id="palette-list" role="listbox" className="palette-list">
            {q.trim() && (
              <li id="pal--1" role="option" aria-selected={sel === -1} className={`palette-item${sel === -1 ? " is-sel" : ""}`} onMouseEnter={() => setSel(-1)} onClick={search}>
                <Icon name="search" /> <span className="grow">ابحث عن «<bdi>{q.trim()}</bdi>» في كل المجموعات</span>
              </li>
            )}
            {items.length > 0 && <li className="palette-label" role="presentation">انتقل إلى</li>}
            {items.map((s, i) => (
              <li key={s.key} id={`pal-${i}`} role="option" aria-selected={sel === i} className={`palette-item${sel === i ? " is-sel" : ""}`} onMouseEnter={() => setSel(i)} onClick={() => go(s.to)}>
                <Icon name={s.icon} /> <bdi className="grow">{s.label}</bdi> <span className="muted small">{s.hint}</span>
              </li>
            ))}
            {!items.length && !q.trim() && !data.loading && <li className="palette-empty">لا توجد مصادر بعد. اكتب كلمة للبحث.</li>}
          </ul>
        </div>
      )}
    </dialog>
  );
}
