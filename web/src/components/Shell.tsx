/* Shell: right sidebar (RTL inline-start), off-canvas under 768 px, and the ⌘K palette. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, signOut } from "../lib/api";
import { useAsync, useDebounced, useMedia } from "../lib/hooks";
import { Link, navigate, useRoute } from "../lib/router";
import type { SessionUser } from "../lib/types";
import { Icon, IconButton } from "./ui";

export const UserContext = createContext<SessionUser | null>(null);
export const useUser = () => useContext(UserContext)!;

const NAV = [
  { to: "/", label: "الرئيسية", icon: "home", match: (p: string) => p === "/" || p.startsWith("/search") },
  { to: "/library", label: "المكتبة", icon: "library", match: (p: string) => p.startsWith("/library") || p.startsWith("/doc") },
  { to: "/ask", label: "محادثات", icon: "chat", match: (p: string) => p.startsWith("/ask") },
  { to: "/reports", label: "التقارير", icon: "report", match: (p: string) => p.startsWith("/reports") },
  { to: "/graph", label: "خريطة الروابط", icon: "graph", match: (p: string) => p.startsWith("/graph") },
  { to: "/history", label: "السجل", icon: "history", match: (p: string) => p.startsWith("/history") },
];

const PaletteContext = createContext<() => void>(() => {});
export const useOpenPalette = () => useContext(PaletteContext);

export function Shell({ user, children }: { user: SessionUser; children: ReactNode }) {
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
    <UserContext.Provider value={user}>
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
            <button type="button" className="nav-search" onClick={() => setPalette(true)} title="بحث (Ctrl+K)">
              <Icon name="search" />
              {!isCollapsed && (
                <>
                  <span>ابحث في المكتبة</span>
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
            <SidebarFoot user={user} collapsed={isCollapsed} active={route.path.startsWith("/settings")} />
          </nav>
          <main id="main" className="main" tabIndex={-1}>
            {children}
          </main>
        </div>
        <SearchPalette open={palette} onClose={() => setPalette(false)} />
      </PaletteContext.Provider>
    </UserContext.Provider>
  );
}

function SidebarFoot({ user, collapsed, active }: { user: SessionUser; collapsed: boolean; active: boolean }) {
  const status = useAsync(() => api.system.status(), [], { pollMs: 30_000 });
  const h = status.data?.health;
  const ok = !!h?.worker.ok && !!h?.llm.ok;
  const tip = !h ? "حالة الخدمات غير معروفة" : ok ? "النماذج تعمل" : !h.worker.ok ? "خدمة النماذج متوقفة — البحث نصي فقط" : "نموذج اللغة غير متاح — الأسئلة والتقارير متوقفة";
  const [menu, setMenu] = useState(false);
  return (
    <div className="sidebar-foot">
      <span className={`health-dot ${h ? (ok ? "is-ok" : "is-warn") : ""}`} role="img" aria-label={tip} title={tip} />
      {!collapsed && <span className="health-label">{ok ? "النماذج تعمل" : h ? "خدمة متأثرة" : "…"}</span>}
      <Link to="/settings" className={`icon-btn${active ? " is-active" : ""}`} aria-label="الإعدادات" title="الإعدادات">
        <Icon name="settings" />
      </Link>
      <div className="user-menu">
        <button type="button" className="icon-btn" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)} title={user.name}>
          <span className="avatar" aria-hidden="true">{user.name.slice(0, 1)}</span>
          <span className="visually-hidden">قائمة الحساب</span>
        </button>
        {menu && (
          <div className="menu" role="menu" onMouseLeave={() => setMenu(false)}>
            <div className="menu-head">
              <strong>{user.name}</strong>
              <bdi className="muted" dir="ltr">{user.email}</bdi>
            </div>
            <button type="button" role="menuitem" className="menu-item" onClick={() => void signOut()}>
              تسجيل الخروج
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- palette */

function SearchPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const dq = useDebounced(q.trim(), 140);
  const suggest = useAsync(() => (dq ? api.search.suggest(dq).then((r) => r.suggestions) : api.search.recent(8).then((r) => r.items.map((i) => i.query))), [dq, open]);
  const items = open ? suggest.data ?? [] : [];

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      setQ("");
      setSel(0);
    }
    if (!open && d.open) d.close();
  }, [open]);
  useEffect(() => setSel(dq ? -1 : 0), [dq]);

  const go = (query: string) => {
    if (!query.trim()) return;
    onClose();
    navigate(`/search?q=${encodeURIComponent(query.trim())}`);
  };

  return (
    <dialog ref={ref} className="palette" aria-label="بحث سريع" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}>
      {open && (
        <div className="palette-inner">
          <div className="palette-field">
            <Icon name="search" size={22} />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="ابحث في المكتبة…"
              aria-label="البحث"
              aria-controls="palette-list"
              aria-activedescendant={items[sel] !== undefined ? `pal-${sel}` : undefined}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(q.trim() ? -1 : 0, s - 1)); }
                else if (e.key === "Enter") { e.preventDefault(); go(sel === -1 ? q : items[sel] ?? q); }
              }}
            />
            <kbd dir="ltr">Esc</kbd>
          </div>
          <p className="palette-label">{dq ? "اقتراحات" : "عمليات بحث سابقة"}</p>
          <ul id="palette-list" role="listbox" className="palette-list">
            {q.trim() && (
              <li id="pal--1" role="option" aria-selected={sel === -1} className={`palette-item${sel === -1 ? " is-sel" : ""}`} onMouseEnter={() => setSel(-1)} onClick={() => go(q)}>
                <Icon name="search" /> ابحث عن «<bdi>{q.trim()}</bdi>»
              </li>
            )}
            {items.map((s, i) => (
              <li key={s} id={`pal-${i}`} role="option" aria-selected={sel === i} className={`palette-item${sel === i ? " is-sel" : ""}`} onMouseEnter={() => setSel(i)} onClick={() => go(s)}>
                <Icon name={dq ? "doc" : "history"} /> <bdi>{s}</bdi>
              </li>
            ))}
            {!items.length && !q.trim() && <li className="palette-empty">لم تبحث بعد. اكتب كلمة أو سؤالًا.</li>}
          </ul>
        </div>
      )}
    </dialog>
  );
}
