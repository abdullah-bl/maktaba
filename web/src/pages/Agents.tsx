/* /agents — how AI agents reach the lake over MCP: URL, ready-to-copy commands, tools, live status. */
import { api } from "../lib/api";
import { errorText, num } from "../lib/format";
import { useAsync, useDocumentTitle } from "../lib/hooks";
import type { McpTool } from "../lib/types";
import { CodeLine, ErrorNote, Icon, Notice, Placeholder, Status } from "../components/ui";

/** CONTRACT §4: shown when the endpoint cannot be asked for its own list. */
const CONTRACT_TOOLS: McpTool[] = [
  { name: "describe_lake", description: "المصادر والمجموعات وملخص بنيتها والروابط والتصنيفات والأعداد ومدى الحداثة.", annotations: { readOnlyHint: true } },
  { name: "list_datasets", description: "ملخصات مجموعات البيانات، لمصدر واحد أو للكل.", annotations: { readOnlyHint: true } },
  { name: "get_dataset_schema", description: "الحقول وأنواعها وأدوارها وعيناتها والتعيين والأعداد.", annotations: { readOnlyHint: true } },
  { name: "search", description: "بحث هجين بالمعنى والكلمات مع مرشحات المجموعة والتصنيف والتاريخ.", annotations: { readOnlyHint: true } },
  { name: "query_records", description: "استعلام دقيق بالحقول داخل مجموعة: شروط وترتيب وحد.", annotations: { readOnlyHint: true } },
  { name: "get_record", description: "السجل كاملًا بحقوله وتصنيفاته وكياناته.", annotations: { readOnlyHint: true } },
  { name: "read_record", description: "نص السجل مقطعًا بمقاطع مع الصفحات.", annotations: { readOnlyHint: true } },
  { name: "get_related", description: "السجلات المرتبطة عبر المجموعات وسبب الربط.", annotations: { readOnlyHint: true } },
  { name: "list_labels", description: "شجرة التصنيف وأعدادها.", annotations: { readOnlyHint: true } },
  { name: "add_record", description: "يضيف سجلًا نصيًا إلى مصدر رفع (أو «ملاحظات الوكلاء»).", annotations: { readOnlyHint: false } },
  { name: "label_record", description: "يسند تصنيفًا إلى سجل.", annotations: { readOnlyHint: false } },
  { name: "sync_source", description: "يطلب مزامنة مصدر الآن.", annotations: { readOnlyHint: false } },
];

export function AgentsPage() {
  useDocumentTitle("الوكلاء");
  const status = useAsync(() => api.system.status(), [], { pollMs: 10_000 });
  const tools = useAsync(() => api.mcp.tools(), [], { pollMs: 30_000 });
  const s = status.data;
  const url = s?.mcp.url ?? `${location.origin}/mcp`;
  const live = !!tools.data;
  const list = tools.data ?? CONTRACT_TOOLS;
  const reads = list.filter((t) => t.annotations?.readOnlyHint !== false);
  const writes = list.filter((t) => t.annotations?.readOnlyHint === false);
  const json = JSON.stringify({ mcpServers: { maktaba: { type: "http", url } } }, null, 2);

  return (
    <div className="page page-agents">
      <header className="page-head">
        <div>
          <h1>الوكلاء (MCP)</h1>
          <p className="muted">يصل الوكيل إلى المخزن عبر MCP: يصف البيانات ويبحث ويستعلم ويقرأ ويستشهد بالسجلات. المحادثة والتقارير عنده، والبيانات هنا.</p>
        </div>
      </header>

      <section className="panel agent-status" aria-labelledby="st-title" aria-live="polite">
        <h2 id="st-title" className="panel-title">الحالة</h2>
        {status.error && !s ? (
          <ErrorNote error={status.error} onRetry={status.reload} />
        ) : !s ? (
          <Placeholder lines={3} />
        ) : (
          <ul className="status-grid">
            <li>
              <span>خادم MCP</span>
              {live ? <Status tone="ok">يعمل · {num(list.length)} أداة</Status> : tools.loading ? <Status tone="quiet">يُفحص…</Status> : <Status tone="error" title={errorText(tools.error)}>لا يستجيب</Status>}
            </li>
            <li>
              <span>نماذج التضمين</span>
              {s.worker.ok ? <Status tone="ok"><bdi dir="ltr">{s.worker.models.join(" · ") || "—"}</bdi></Status> : <Status tone="error" title={s.worker.error ?? undefined}>متوقفة — البحث نصي فقط</Status>}
            </li>
            <li>
              <span>نموذج اللغة المحلي</span>
              {s.llm.ok ? <Status tone="ok"><bdi dir="ltr">{s.llm.model}</bdi></Status> : <Status tone="quiet" title={s.llm.error ?? undefined}>غير متاح — اقتراح التصنيفات متوقف</Status>}
            </li>
            <li>
              <span>المزامنة</span>
              <span className="small">{num(s.queues.sync.running)} جارية · {num(s.queues.sync.pending)} في الانتظار</span>
            </li>
            <li>
              <span>المعالجة</span>
              <span className="small">{num(s.queues.process.running)} جارية · {num(s.queues.process.pending)} في الانتظار</span>
            </li>
            <li>
              <span>الإصدار</span>
              <bdi className="mono small" dir="ltr">{s.version}</bdi>
            </li>
          </ul>
        )}
      </section>

      <section className="panel" aria-labelledby="connect-title">
        <h2 id="connect-title" className="panel-title">اربط وكيلًا</h2>
        <div className="connect-block">
          <h3>العنوان</h3>
          <CodeLine code={url} />
        </div>
        <div className="connect-block">
          <h3>Claude Code عبر HTTP</h3>
          <CodeLine code={`claude mcp add --transport http maktaba ${url}`} />
        </div>
        <div className="connect-block">
          <h3>عبر stdio</h3>
          <p className="muted small">لوكلاء يشغّلون خادم MCP كعملية محلية. يمرّر الجسر الرسائل إلى العنوان أعلاه.</p>
          {s ? <CodeLine code={s.mcp.stdio} /> : <Placeholder lines={1} />}
          {s && <CodeLine code={`claude mcp add maktaba -- ${s.mcp.stdio}`} />}
        </div>
        <details className="connect-block">
          <summary>إعداد JSON لوكلاء آخرين</summary>
          <pre className="json-block" dir="ltr">{json}</pre>
        </details>
        <Notice>
          لا مفاتيح ولا حسابات: الخادم يستمع على <bdi className="mono" dir="ltr">127.0.0.1</bdi> فقط، فمن يشغّل وكيلًا على هذا الجهاز يصل إليه، ولا يصل إليه أحد من خارجه. يرفض الخادم الطلبات القادمة من صفحات مواقع أخرى.
        </Notice>
      </section>

      <section className="panel" aria-labelledby="tools-title">
        <div className="section-head">
          <h2 id="tools-title">الأدوات</h2>
          <span className="muted small">{live ? "من الخادم مباشرة" : "من العقد — الخادم لم يُرجع قائمته"}</span>
        </div>
        <ToolGroup title="قراءة" note="لا تغيّر شيئًا." tools={reads} />
        <ToolGroup title="كتابة" note="تضيف سجلًا أو تصنيفًا أو تطلب مزامنة؛ لا تحذف ولا تكتب في المصادر الأصلية." tools={writes} />
      </section>

      <section className="panel" aria-labelledby="guide-title">
        <h2 id="guide-title" className="panel-title">كيف يستخدمها الوكيل</h2>
        <p className="muted small">يقدّم الخادم هذا الترتيب للوكيل في تعليماته وفي الموجّه <bdi className="mono" dir="ltr">how_to_use_maktaba</bdi>.</p>
        <ol className="guide-steps">
          <li><bdi className="mono" dir="ltr">describe_lake</bdi> أولًا ليعرف المصادر والمجموعات وحقولها.</li>
          <li><bdi className="mono" dir="ltr">search</bdi> للبحث بالمعنى، ثم <bdi className="mono" dir="ltr">query_records</bdi> للشروط الدقيقة على الحقول.</li>
          <li><bdi className="mono" dir="ltr">read_record</bdi> لقراءة النص، ثم <bdi className="mono" dir="ltr">get_related</bdi> لتتبّع الروابط بين المجموعات.</li>
          <li>يستشهد بكل سجل بصيغة <bdi className="mono" dir="ltr">[record:&lt;id&gt;]</bdi> مع اسم مجموعته، ولا يخترع بيانات.</li>
        </ol>
      </section>
    </div>
  );
}

function ToolGroup({ title, note, tools }: { title: string; note: string; tools: McpTool[] }) {
  if (!tools.length) return null;
  return (
    <div className="tool-group">
      <h3>{title} <span className="muted small">— {note}</span></h3>
      <ul className="tool-list">
        {tools.map((t) => (
          <li key={t.name}>
            <span className="tool-name">
              <Icon name={t.annotations?.readOnlyHint === false ? "edit" : "search"} size={14} />
              <bdi className="mono" dir="ltr">{t.name}</bdi>
            </span>
            <span className="tool-desc">
              {t.title && t.title !== t.name && <strong>{t.title}</strong>}
              {t.description && <span>{t.description}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
