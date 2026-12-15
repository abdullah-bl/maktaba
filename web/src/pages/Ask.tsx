/* /ask, /ask/:id — agentic Q&A with history, visible steps and [R#] citations (UI_SPEC §6.6). */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { api } from "../lib/api";
import { ago, count, errorText, ms, num } from "../lib/format";
import { useAsync, useDocumentTitle, useMedia } from "../lib/hooks";
import { renderMarkdown } from "../lib/markdown";
import { Link, navigate, useRoute } from "../lib/router";
import type { Message, Ref } from "../lib/types";
import { Button, ErrorNote, Icon, IconButton, Placeholder } from "../components/ui";

export function AskPage({ id }: { id: string | null }) {
  const { query } = useRoute();
  const wide = useMedia("(min-width: 900px)");
  const [filter, setFilter] = useState("");
  const list = useAsync(() => api.conversations.list({ limit: 30 }), [id]);
  useDocumentTitle("محادثات");

  const items = (list.data?.items ?? []).filter((c) => !filter.trim() || c.title.includes(filter.trim()));
  const rail = (
    <aside className="conv-rail" aria-label="المحادثات">
      <Button variant="primary" icon="plus" onClick={() => navigate("/ask")}>محادثة جديدة</Button>
      <input type="search" className="filter-input" placeholder="ابحث في المحادثات" aria-label="ابحث في المحادثات" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {list.loading && !list.data ? <Placeholder lines={5} /> : items.length === 0 ? (
        <p className="muted small">{filter ? "لا محادثات بهذا الاسم." : "لم تبدأ محادثة بعد."}</p>
      ) : (
        <ul className="conv-list">
          {items.map((c) => (
            <li key={c.id}>
              <Link to={`/ask/${c.id}`} className={`conv-item${c.id === id ? " is-active" : ""}`} aria-current={c.id === id ? "page" : undefined}>
                <span className="conv-title" dir="auto">{c.title}</span>
                <span className="muted small">{ago(c.lastMessageAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );

  return (
    <div className="page page-ask">
      {wide && rail}
      <Thread key={id ?? "new"} id={id} initialQ={query.get("q") ?? ""} docId={query.get("doc")} collectionId={query.get("collection")} onChanged={list.reload} />
    </div>
  );
}

function Thread({ id, initialQ, docId, collectionId, onChanged }: { id: string | null; initialQ: string; docId: string | null; collectionId: string | null; onChanged: () => void }) {
  const conv = useAsync(() => (id ? api.conversations.get(id) : Promise.resolve(null)), [id]);
  const [messages, setMessages] = useState<Message[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (conv.data) setMessages(conv.data.messages); }, [conv.data]);

  // follow a running answer
  const running = messages.find((m) => m.status === "running");
  useEffect(() => {
    if (!running) return;
    const stop = api.agent.watch(running.id, (m) => {
      setMessages((ms) => ms.map((x) => (x.id === m.id ? m : x)));
      if (m.status !== "running") onChanged();
    }, () => {});
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running?.id]);
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [messages.length, running?.partial?.length]);

  const send = async (question: string, scope: Scope, model: string) => {
    let cid = id;
    if (!cid) cid = (await api.conversations.create()).id;
    const { messageId } = await api.agent.ask({ conversationId: cid, question, model, collectionId: scope.collectionId, docIds: scope.docIds });
    if (!id) { navigate(`/ask/${cid}`, { replace: false }); onChanged(); return; }
    const fresh = await api.conversations.get(cid);
    setMessages(fresh.messages);
    void messageId;
    onChanged();
  };

  if (conv.error) return <div className="thread"><ErrorNote error={conv.error} onRetry={conv.reload} /></div>;

  return (
    <section className="thread" aria-label={conv.data?.conversation.title ?? "محادثة جديدة"}>
      <div className="thread-scroll">
        {id && conv.loading && !conv.data ? <Placeholder lines={6} block /> : messages.length === 0 ? (
          <Suggestions onPick={(q) => void send(q, { collectionId: collectionId, docIds: docId ? [docId] : undefined }, "")} />
        ) : (
          messages.map((m) => (m.role === "user" ? (
            <div key={m.id} className="msg-user" dir="auto">{m.content}</div>
          ) : (
            <Answer key={m.id} m={m} onRetry={() => { const q = messages[messages.indexOf(m) - 1]?.content; if (q) void send(q, {}, m.model ?? ""); }} />
          )))
        )}
        <div ref={endRef} />
      </div>
      <Composer initial={initialQ} docId={docId} collectionId={collectionId} busy={!!running} onStop={() => running && void api.agent.cancel(running.id)} onSend={send} />
    </section>
  );
}

function Suggestions({ onPick }: { onPick: (q: string) => void }) {
  const docs = useAsync(() => api.documents.list({ limit: 12 }), []);
  const qs = useMemo(() => {
    const ready = (docs.data?.items ?? []).filter((d) => d.status === "ready");
    const pick = [ready[0], ready[3], ready[6], ready[9]].filter(Boolean);
    return pick.map((d) => `ما أهم ما يذكره «${d!.title}»؟`);
  }, [docs.data]);
  return (
    <div className="ask-empty">
      <h1>اسأل المكتبة</h1>
      <p className="muted">تُبنى الإجابة من مستنداتك، وتشير كل جملة فيها إلى المقطع الذي جاءت منه.</p>
      {qs.length > 0 && (
        <ul className="suggested">
          {qs.map((q) => <li key={q}><button type="button" className="suggest-btn" onClick={() => onPick(q)} dir="auto">{q}</button></li>)}
        </ul>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- answer */

const RUNNING_LABEL = (m: Message) => (m.partial ? "أكتب الإجابة…" : m.steps.some((s) => s.tool === "read_document") ? "أقرأ المستندات…" : "أبحث في المكتبة…");

function Answer({ m, onRetry }: { m: Message; onRetry: () => void }) {
  const [open, setOpen] = useState(false);
  const [pop, setPop] = useState<{ ref: Ref; x: number; y: number } | null>(null);
  const [fb, setFb] = useState<1 | -1 | null>(null);
  const text = m.status === "running" ? m.partial ?? "" : m.content;
  const html = useMemo(() => renderMarkdown(text), [text]);
  const refs = useMemo(() => new Map([...m.refs, ...m.citations].map((r) => [r.ref, r])), [m.refs, m.citations]);
  const searches = m.steps.filter((s) => s.tool === "search_library").length;
  const reads = m.steps.filter((s) => s.tool === "read_document").length;

  const onCite = (e: ReactMouseEvent<HTMLDivElement>, kind: "click" | "hover") => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]");
    if (!el) { if (kind === "hover") setPop(null); return; }
    const r = refs.get(el.dataset.ref ?? "");
    if (!r) return;
    if (kind === "click") { navigate(`/doc/${r.docId}?chunk=${encodeURIComponent(r.chunkId)}`); return; }
    const box = el.getBoundingClientRect();
    setPop({ ref: r, x: box.left + box.width / 2, y: box.bottom + 8 });
  };

  return (
    <article className={`msg-answer${m.status === "error" ? " is-error" : ""}`} aria-live={m.status === "running" ? "polite" : undefined} aria-busy={m.status === "running"}>
      {m.steps.length > 0 && (
        <div className="steps">
          <button type="button" className="steps-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name="down" size={14} />
            {searches ? `بحث · ${count(searches, ["استعلام واحد", "استعلامان", "استعلامات", "استعلامًا"])}` : "خطوات"}
            {reads ? ` · قرأ ${count(reads, ["مستندًا واحدًا", "مستندين", "مستندات", "مستندًا"])}` : ""}
          </button>
          {open && (
            <ol className="step-list">
              {m.steps.map((s, i) => <li key={i}><strong dir="auto">{s.label}</strong>{s.detail && <span className="muted" dir="auto"> — {s.detail}</span>}</li>)}
            </ol>
          )}
        </div>
      )}
      {m.status === "running" && (
        <p className="running"><span className="pulse-dot" aria-hidden="true" /> {RUNNING_LABEL(m)}</p>
      )}
      {text && (
        <div
          className="answer-body prose"
          dir="auto"
          dangerouslySetInnerHTML={{ __html: html }}
          onClick={(e) => onCite(e, "click")}
          onMouseOver={(e) => onCite(e, "hover")}
          onMouseLeave={() => setPop(null)}
          onFocus={(e) => onCite(e as unknown as ReactMouseEvent<HTMLDivElement>, "hover")}
          onBlur={() => setPop(null)}
        />
      )}
      {pop && (
        <div className="cite-pop" role="tooltip" style={{ insetInlineStart: undefined, left: Math.max(12, Math.min(window.innerWidth - 332, pop.x - 160)), top: pop.y }}>
          <strong dir="auto">{pop.ref.title}</strong>
          {pop.ref.page !== null && <span className="muted small"> · ص {num(pop.ref.page)}</span>}
          <p dir="auto">{pop.ref.snippet}</p>
        </div>
      )}
      {m.status === "error" && (
        <div className="notice notice-error" role="alert"><Icon name="alert" /><span>{m.error ?? "تعذّرت الإجابة."}</span><Button size="sm" variant="quiet" icon="refresh" onClick={onRetry}>إعادة المحاولة</Button></div>
      )}
      {m.status === "cancelled" && <p className="muted small">أوقفت الإجابة.</p>}
      {m.status === "done" && (
        <footer className="answer-foot">
          {m.citations.length > 0 && (
            <details className="sources">
              <summary>المصادر ({num(m.citations.length)})</summary>
              <ol>
                {m.citations.map((r) => (
                  <li key={r.ref}><span className="ref-badge">{r.ref}</span> <Link to={`/doc/${r.docId}?chunk=${encodeURIComponent(r.chunkId)}`} dir="auto">{r.title}</Link>{r.page !== null && <span className="muted small"> · ص {num(r.page)}</span>}</li>
                ))}
              </ol>
            </details>
          )}
          {!m.citations.length && m.refs.length === 0 && <Link to="/search" className="link-btn">ابحث بكلمات أقل</Link>}
          <span className="muted small">{m.model && <bdi dir="ltr">{m.model}</bdi>}{m.latencyMs ? ` · ${ms(m.latencyMs)}` : ""}</span>
          <span className="fb">
            <IconButton icon="thumbUp" label="إجابة مفيدة" aria-pressed={fb === 1} onClick={() => { setFb(1); void api.agent.feedback({ id: m.id, value: 1 }); }} />
            <IconButton icon="thumbDown" label="إجابة غير مفيدة" aria-pressed={fb === -1} onClick={() => { setFb(-1); void api.agent.feedback({ id: m.id, value: -1 }); }} />
          </span>
        </footer>
      )}
    </article>
  );
}

/* --------------------------------------------------------------- composer */

type Scope = { collectionId?: string | null; docIds?: string[] };

function Composer({ initial, docId, collectionId, busy, onStop, onSend }: { initial: string; docId: string | null; collectionId: string | null; busy: boolean; onStop: () => void; onSend: (q: string, scope: Scope, model: string) => Promise<void> }) {
  const [text, setText] = useState(initial);
  const [scope, setScope] = useState(docId ? `doc:${docId}` : collectionId ? `col:${collectionId}` : "all");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const settings = useAsync(() => api.settings.get(), []);
  const cols = useAsync(() => api.collections.list(), []);
  const doc = useAsync(() => (docId ? api.documents.get(docId) : Promise.resolve(null)), [docId]);
  const [model, setModel] = useState("");
  useEffect(() => { if (settings.data && !model) setModel(settings.data.llmModel); }, [settings.data, model]);

  const submit = async () => {
    const q = text.trim();
    if (!q || busy || sending) return;
    setSending(true);
    setError(null);
    try {
      const s: Scope = scope.startsWith("doc:") ? { docIds: [scope.slice(4)] } : scope.startsWith("col:") ? { collectionId: scope.slice(4) } : {};
      await onSend(q, s, model);
      setText("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
  };

  return (
    <div className="composer">
      {error && <p className="form-error" role="alert">{error}</p>}
      <textarea value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="اسأل عن أي شيء في مكتبتك…" aria-label="سؤالك" rows={2} dir="auto" />
      <div className="composer-bar">
        <select aria-label="نطاق السؤال" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="all">كل المكتبة</option>
          {doc.data && <option value={`doc:${doc.data.id}`}>المستند: {doc.data.title}</option>}
          {cols.data?.items.map((c) => <option key={c.id} value={`col:${c.id}`}>مجموعة: {c.name}</option>)}
        </select>
        <select aria-label="النموذج" value={model} onChange={(e) => setModel(e.target.value)}>
          {settings.data?.llmProviders.map((p) => (
            <optgroup key={p.id} label={p.label}>
              {p.models.map((mm) => <option key={mm.id} value={mm.id}>{mm.label}</option>)}
            </optgroup>
          ))}
        </select>
        <span className="grow" />
        {busy ? (
          <Button variant="secondary" icon="stop" onClick={onStop}>إيقاف</Button>
        ) : (
          <Button variant="primary" icon="send" busy={sending} disabled={!text.trim()} onClick={() => void submit()}>أرسل</Button>
        )}
      </div>
    </div>
  );
}


