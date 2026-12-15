/* /connect?request=… — an AI agent asks to use the library over MCP (onebase docs/mcp.md).
 * Shown full screen, outside the shell. Never inside a frame: approving there could be
 * clickjacked. Shows where approving sends the user, since an agent's name can be anything. */
import { useEffect, useState } from "react";
import { mcp, type McpRequest } from "../lib/api";
import { errorText } from "../lib/format";
import { useDocumentTitle } from "../lib/hooks";
import { Button, Notice, Placeholder } from "../components/ui";

const SCOPE_AR: Record<string, string> = {
  read: "البحث في المستندات والتقارير وقراءتها",
  write: "إضافة مستندات وربطها",
  agent: "طرح الأسئلة وكتابة التقارير بنموذج اللغة",
};

export function ConnectPage({ requestId }: { requestId: string | null }) {
  useDocumentTitle("ربط وكيل ذكي");
  const framed = window.top !== window.self;
  const [req, setReq] = useState<McpRequest | null>(null);
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (framed || !requestId) return;
    mcp.request(requestId).then((r) => {
      setReq(r);
      setKeep(new Set(r.scopes.map((s) => s.scope)));
    }, (e) => setError(errorText(e)));
  }, [framed, requestId]);

  const answer = async (approve: boolean) => {
    if (!requestId) return;
    setBusy(true);
    try {
      const { redirect } = await mcp.authorize({ request: requestId, approve, scopes: [...keep] });
      location.assign(redirect);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <div className="welcome">
      <header className="welcome-top"><span className="brand">مكتبة</span></header>
      <main className="connect panel">
        {framed ? (
          <Notice tone="warn">لا يمكن عرض هذه الصفحة داخل إطار. افتحها في نافذة مستقلة.</Notice>
        ) : !requestId ? (
          <Notice tone="warn">هذه الصفحة تُفتح من وكيل ذكي يطلب الاتصال بالمكتبة.</Notice>
        ) : error ? (
          <Notice tone="warn">{error}</Notice>
        ) : !req ? (
          <Placeholder lines={4} />
        ) : (
          <>
            <h1 className="panel-title">هل تسمح لـ«<bdi>{req.client.name}</bdi>» باستخدام مكتبتك؟</h1>
            <p className="muted small">بعد الموافقة ستعود إلى <bdi dir="ltr" className="mono">{req.client.redirectHost}</bdi>. اسم الوكيل يختاره الوكيل نفسه، أما هذا العنوان فلا يمكن تزويره.</p>
            <fieldset className="connect-scopes">
              <legend className="small">ما يُسمح له به:</legend>
              {req.scopes.map((s) => (
                <label key={s.scope} className="toggle">
                  <input type="checkbox" checked={keep.has(s.scope)} onChange={(e) => {
                    const next = new Set(keep);
                    if (e.target.checked) next.add(s.scope); else next.delete(s.scope);
                    setKeep(next);
                  }} />
                  <span>{SCOPE_AR[s.scope] ?? s.description}</span>
                </label>
              ))}
            </fieldset>
            <p className="muted small">يعمل الوكيل باسمك ويرى ما تراه فقط. يمكنك فصله في أي وقت من الإعدادات ← الوكلاء.</p>
            <div className="connect-actions">
              <Button variant="primary" busy={busy} disabled={!keep.size} onClick={() => void answer(true)}>اسمح</Button>
              <Button variant="quiet" disabled={busy} onClick={() => void answer(false)}>ارفض</Button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
