/* Routes (CONTRACT §5). No sign-in: access is the machine (CONTRACT §0). */
import { Shell } from "./components/Shell";
import { Empty, ToastHost } from "./components/ui";
import { Link, useRoute } from "./lib/router";
import { MapPage } from "./pages/Map";
import { SourcesPage } from "./pages/Sources";
import { SourceNewPage } from "./pages/SourceNew";
import { SourcePage } from "./pages/Source";
import { DatasetPage } from "./pages/Dataset";
import { RecordPage } from "./pages/Record";
import { ExplorePage } from "./pages/Explore";
import { LabelsPage } from "./pages/Labels";
import { AgentsPage } from "./pages/Agents";
import { SettingsPage } from "./pages/Settings";

export function App() {
  const route = useRoute();
  const [first, id, extra] = route.parts;
  let page = null;
  switch (first) {
    case undefined: page = <MapPage />; break;
    case "sources":
      page = !id ? <SourcesPage /> : id === "new" ? <SourceNewPage /> : !extra ? <SourcePage key={id} id={id} /> : null;
      break;
    case "datasets": page = id && !extra ? <DatasetPage key={id} id={id} /> : null; break;
    case "records": page = id && !extra ? <RecordPage key={id} id={id} /> : null; break;
    case "explore": page = <ExplorePage />; break;
    case "labels": page = <LabelsPage />; break;
    case "agents": page = <AgentsPage />; break;
    case "settings": page = <SettingsPage />; break;
  }
  return (
    <>
      <Shell>
        {page ?? (
          <div className="page">
            <Empty title="الصفحة غير موجودة." action={<Link to="/" className="btn btn-primary btn-md">العودة إلى خريطة البيانات</Link>} />
          </div>
        )}
      </Shell>
      <ToastHost />
    </>
  );
}
