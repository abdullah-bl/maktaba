import { lazy, Suspense, useEffect, useState } from "react";
import { getSession, onSessionChange } from "./lib/api";
import { navigate, useRoute } from "./lib/router";
import type { SessionUser } from "./lib/types";
import { Shell } from "./components/Shell";
import { Empty, Placeholder, ToastHost } from "./components/ui";
import { Link } from "./lib/router";
import { Welcome } from "./pages/Welcome";
import { Home } from "./pages/Home";
import { SearchPage } from "./pages/Search";
import { LibraryPage } from "./pages/Library";
import { DocPage } from "./pages/Doc";
import { AskPage } from "./pages/Ask";
import { ReportsPage, ReportPage } from "./pages/Reports";
import { HistoryPage } from "./pages/History";
import { SettingsPage } from "./pages/Settings";
import { ConnectPage } from "./pages/Connect";

// d3-force only loads with the graph screen.
const GraphPage = lazy(() => import("./pages/Graph").then((m) => ({ default: m.GraphPage })));

export function App() {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [offline, setOffline] = useState(false);
  const route = useRoute();

  useEffect(() => {
    const off = onSessionChange(setUser);
    getSession().then(setUser, () => {
      setOffline(true);
      setUser(null);
    });
    return off;
  }, []);

  useEffect(() => {
    if (user === null && route.path !== "/welcome") navigate(`/welcome${route.path !== "/" ? `?next=${encodeURIComponent(route.path + (route.query.toString() ? `?${route.query}` : ""))}` : ""}`, { replace: true });
    if (user && route.path === "/welcome") navigate(route.query.get("next") ?? "/", { replace: true });
  }, [user, route.path, route.query]);

  if (user === undefined) return <div className="boot" aria-busy="true"><span className="brand">مكتبة</span></div>;
  if (!user) return (<><Welcome offline={offline} /><ToastHost /></>);

  if (route.path === "/connect") return (<><ConnectPage requestId={route.query.get("request")} /><ToastHost /></>);
  const [first, id] = route.parts;
  let page;
  switch (first) {
    case undefined: page = <Home />; break;
    case "search": page = <SearchPage />; break;
    case "library": page = <LibraryPage />; break;
    case "doc": page = id ? <DocPage id={id} /> : null; break;
    case "ask": page = <AskPage id={id ?? null} />; break;
    case "reports": page = id ? <ReportPage id={id} /> : <ReportsPage />; break;
    case "graph": page = <Suspense fallback={<div className="page"><Placeholder lines={6} /></div>}><GraphPage /></Suspense>; break;
    case "history": page = <HistoryPage />; break;
    case "settings": page = <SettingsPage />; break;
    default: page = null;
  }
  return (
    <>
      <Shell user={user}>
        {page ?? (
          <div className="page">
            <Empty title="الصفحة غير موجودة." action={<Link to="/" className="btn btn-primary btn-md">العودة إلى البحث</Link>} />
          </div>
        )}
      </Shell>
      <ToastHost />
    </>
  );
}
