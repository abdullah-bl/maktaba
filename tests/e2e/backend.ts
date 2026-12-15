// End-to-end check of the real backend over HTTP: accounts, settings, uploads and ingest, search,
// Ask, reports, graph, history, health and MCP (API key, scopes, tools). Not part of `bun test`:
// it needs a fresh backend wired to the fakes —
//   bun tests/fakes/fake-worker.ts 8796 & bun tests/fakes/fake-llm.ts 1235 &
//   WORKER_URL=http://127.0.0.1:8796 LLM_DEFAULT_MODEL=fake/librarian-1 \
//   LLM_PROVIDERS='[{"id":"fake","label":"Fake","baseUrl":"http://127.0.0.1:1235/v1","models":[{"id":"fake/librarian-1"}]}]' \
//   bunx onebase dev --port 8791 --data /tmp/maktaba-e2e      (an empty data folder)
//   bun tests/e2e/backend.ts
// The first account it creates becomes the owner; credentials come from E2E_EMAIL / E2E_PASSWORD
// or .mock/test-account.json.
// End-to-end run against the real onebase backend (fake worker + fake LLM).
const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:8791";
const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const creds = (process.env.E2E_EMAIL && process.env.E2E_PASSWORD ? { email: process.env.E2E_EMAIL, password: process.env.E2E_PASSWORD } : await Bun.file(`${ROOT}/.mock/test-account.json`).json()) as { email: string; password: string; name?: string };
let token = "";
const fails: string[] = [];
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "✓" : "✗"} ${what}`); if (!cond) fails.push(what); };

async function fn<T = any>(kind: "query" | "mutation" | "action", path: string, args: object = {}): Promise<T> {
  const r = await fetch(`${BASE}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ path, args }) });
  const b = (await r.json()) as any;
  if (b.status !== "success") throw Object.assign(new Error(`${path}: ${b.errorData?.message ?? b.errorMessage}`), { data: b.errorData, http: r.status });
  return b.value;
}
async function expectErr(p: Promise<unknown>, code: string, what: string) {
  try { await p; ok(false, `${what} (no error)`); } catch (e: any) { ok(e.data?.code === code, `${what} → ${e.data?.code ?? e.message}`); }
}
const wait = async <T>(f: () => Promise<T>, done: (v: T) => boolean, ms = 60_000) => {
  const end = Date.now() + ms; let v = await f();
  while (!done(v) && Date.now() < end) { await Bun.sleep(500); v = await f(); }
  return v;
};

// accounts
const st = await fn("query", "account:status");
ok(st.ownerExists === false && st.signUpOpen === true, `status before sign-up ${JSON.stringify(st)}`);
ok((await fn("query", "account:me")) === null, "me is null signed out");
await expectErr(fn("query", "documents:list"), "unauthenticated", "documents:list signed out");
await expectErr(fn("action", "account:signUp", { name: "x", email: "bad", password: "12345678" }), "bad_request", "bad email refused");
await fn("action", "account:signUp", { name: creds.name ?? "المالك", email: creds.email, password: creds.password });
const si = await fetch(`${BASE}/api/auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "password", params: { flow: "signIn", email: creds.email, password: creds.password } }) });
token = ((await si.json()) as any).token;
ok(!!token, "signed in");
const me = await fn("query", "account:me");
ok(me?.role === "owner", `first account is owner (${me?.role})`);
await expectErr(fn("action", "account:signUp", { name: "x", email: creds.email, password: "12345678" }), "conflict", "duplicate email refused");

// settings
const s = await fn("query", "settings:get");
ok(s.llmModel === "fake/librarian-1" && s.llmProviders.length === 1, `settings from env: ${s.llmModel}`);
const dm = await fn("action", "settings:discoverModels", { providerId: "fake", baseUrl: "http://127.0.0.1:1235/v1" });
ok(dm.ok && dm.models.length === 1, `discoverModels → ${dm.models.map((m: any) => m.id)}`);
await fn("mutation", "settings:update", { signUpOpen: false });
ok((await fn("query", "account:status")).signUpOpen === false, "sign-up closed by owner");

// collections
const col = await fn("mutation", "collections:create", { name: "تجارب" });
ok(!!col.id, "collection created");

// documents
async function upload(file: string, collectionId?: string) {
  const bytes = await Bun.file(`${ROOT}/samples/${file}`).arrayBuffer();
  const t = await fn("mutation", "documents:uploadUrl", { filename: file, sizeBytes: bytes.byteLength });
  const r = await fetch(t.uploadUrl.startsWith("http") ? t.uploadUrl : `${BASE}${t.uploadUrl}`, { method: "POST", headers: { "content-type": file.endsWith(".pdf") ? "application/pdf" : "text/html" }, body: bytes });
  const { storageId } = (await r.json()) as any;
  return fn("mutation", "documents:addUploaded", { storageId, filename: file, collectionId });
}
const d1 = await upload("الإعلان-العالمي-لحقوق-الإنسان.pdf", col.id);
const d2 = await upload("الطاقة-المتجددة-في-السعودية.pdf");
const d3 = await upload("دليل-مكتبة-السريع.html");
const d4 = await fn("mutation", "documents:addText", { text: "# ملاحظة عن الرياض\n\nالرياض عاصمة المملكة العربية السعودية وأكبر مدنها.\n\nتقع في وسط شبه الجزيرة العربية." });
await expectErr(upload("الإعلان-العالمي-لحقوق-الإنسان.pdf"), "bad_request", "duplicate upload refused");
await expectErr(fn("action", "documents:addUrl", { url: "http://127.0.0.1:8796/health" }), "bad_request", "private URL refused");
await expectErr(fn("mutation", "documents:uploadUrl", { filename: "x.exe" }), "bad_request", "unsupported type refused");
const ids = [d1.id, d2.id, d3.id, d4.id];
const list = await wait(() => fn("query", "documents:list", {}), (l: any) => l.items.filter((d: any) => ids.includes(d.id)).every((d: any) => d.status === "ready" || d.status === "error"), 120_000);
for (const d of list.items) ok(d.status === "ready", `${d.title}: ${d.status} · ${d.chunkCount} chunks${d.error ? ` · ${d.error}` : ""}`);
const enriched = await wait(() => fn("query", "documents:get", { id: d1.id }), (d: any) => d.enrichStatus !== "running" && d.linkStatus !== "running", 30_000);
ok(enriched.enrichStatus === "done" && enriched.keyPoints.length === 3, `enrich ${enriched.enrichStatus}`);
ok(enriched.linkStatus === "done", `links ${enriched.linkStatus} (${enriched.links.length} links)`);
ok(enriched.collectionName === "تجارب" && enriched.sections.length >= 0 && !!enriched.downloadUrl, `detail: collection ${enriched.collectionName}, ${enriched.sections.length} sections`);
const rd = await fn("query", "documents:read", { id: d1.id, limit: 5 });
ok(rd.chunks.length === 5 && rd.nextOffset === 5, `read 5 chunks, next ${rd.nextOffset}`);
const body = await fn("query", "documents:body", { id: d4.id });
ok(body.markdown.includes("الرياض"), "body markdown");

// search
const sr = await fn("action", "search:run", { query: "حقوق الإنسان والحرية" });
ok(sr.hits.length > 0 && sr.hits[0].docId === d1.id, `search: ${sr.hits.length} hits, top «${sr.hits[0]?.title}» score ${sr.hits[0]?.score}, reranked ${sr.reranked}, degraded ${JSON.stringify(sr.degraded)}`);
ok(sr.hits[0].highlights.length > 0, `highlights ${JSON.stringify(sr.hits[0].highlights.slice(0, 2))}`);
ok(Object.keys(sr.models).join(",") === "fts,embeddinggemma,bge-m3,reranker" || Object.keys(sr.models).length >= 3, `models ${JSON.stringify(Object.fromEntries(Object.entries(sr.models).map(([k, v]: any) => [k, v.candidates])))}`);
const sr2 = await fn("action", "search:run", { query: "عاصمة السعودية", docId: d4.id });
ok(sr2.hits.every((h: any) => h.docId === d4.id) && sr2.hits.length > 0, `docId-scoped search ${sr2.hits.length}`);
ok((await fn("query", "searches:recent", {})).items.length === 2, "two recent searches");
ok((await fn("query", "search:suggest", { q: "حقوق" })).suggestions.length > 0, "suggest");

// ask
const conv = await fn("mutation", "conversations:create", {});
const { messageId } = await fn("action", "agent:ask", { conversationId: conv.id, question: "ما حقوق الإنسان في الإعلان العالمي؟" });
const m = await wait(() => fn("query", "messages:get", { id: messageId }), (x: any) => x.status !== "running", 60_000);
ok(m.status === "done", `answer ${m.status}${m.error ? `: ${m.error}` : ""}`);
ok(!m.content.includes("[R99]") && /\[R\d\]/.test(m.content), `citations validated: ${m.content.slice(0, 90)}`);
ok(m.steps.length === 2 && m.citations.length >= 1, `steps ${m.steps.map((x: any) => x.label).join(" | ")}; citations ${m.citations.map((c: any) => c.ref)}`);
const cg = await fn("query", "conversations:get", { id: conv.id });
ok(cg.messages.length === 2 && cg.conversation.title.startsWith("ما حقوق"), `conversation titled «${cg.conversation.title}»`);

// reports
const rep = await fn("action", "reports:create", { topic: "حقوق الإنسان" });
const r = await wait(() => fn("query", "reports:get", { id: rep.id }), (x: any) => x.status === "ready" || x.status === "error", 90_000);
ok(r.status === "ready", `report ${r.status}${r.error ? `: ${r.error}` : ""} · ${r.wordCount} words · ${r.sources.length} sources · title «${r.title}»`);
ok(r.contentMd?.includes("## المصادر") && !r.contentMd.includes("[R99]"), "report has sources, no invented refs");
const ex = await fn("query", "reports:exportFile", { id: rep.id, format: "html" });
ok(ex.filename.endsWith(".html") && ex.content.includes('dir="rtl"'), `export ${ex.filename}`);

// graph, links, history, system
const ln = await fn("mutation", "links:create", { docIdA: d2.id, docIdB: d4.id, note: "كلاهما عن السعودية" });
const g = await fn("query", "graph:get", {});
ok(g.nodes.length === 4 && g.edges.some((e: any) => e.linkId === ln.id), `graph ${g.nodes.length} nodes ${g.edges.length} edges (${[...new Set(g.edges.map((e: any) => e.kind))]})`);
await fn("mutation", "documents:markOpened", { id: d1.id });
const h = await fn("query", "history:recent", {});
ok(new Set(h.items.map((i: any) => i.kind)).size === 4, `history kinds ${[...new Set(h.items.map((i: any) => i.kind))]}`);
const health = await fn("action", "system:health", {});
ok(health.worker.ok && health.llm.ok && health.counts.ready === 4, `health worker ${health.worker.ok} llm ${health.llm.ok} ready ${health.counts.ready}`);
await fn("mutation", "documents:remove", { id: d3.id });
ok(!(await fn("query", "documents:list", {})).items.some((d: any) => d.id === d3.id), "removed doc hidden");
await fn("mutation", "documents:restore", { id: d3.id });

// MCP
const keyRes = await fetch(`${BASE}/api/mcp/keys`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "e2e", scopes: ["read", "agent"] }) });
const { key } = (await keyRes.json()) as any;
ok(key?.startsWith("ob_mcpk_"), "MCP key created");
let rpcId = 0;
const rpc = async (method: string, params: object = {}) => {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
ok(init.body?.result?.serverInfo?.name === "Maktaba", `initialize → ${init.body?.result?.serverInfo?.name}`);
const tl = await rpc("tools/list");
const names = tl.body?.result?.tools?.map((t: any) => t.name) ?? [];
ok(names.includes("search_library") && names.includes("ask_library") && !names.includes("add_document"), `tools (read+agent): ${names.length} — ${names.join(", ")}`);
const ms = await rpc("tools/call", { name: "search_library", arguments: { query: "الطاقة المتجددة", limit: 3 } });
const sc = ms.body?.result?.structuredContent;
ok(sc?.hits?.length > 0 && sc.hits[0].docId === d2.id, `mcp search → «${sc?.hits?.[0]?.title}»`);
const mr = await rpc("tools/call", { name: "read_document", arguments: { docId: d4.id } });
ok(mr.body?.result?.structuredContent?.content?.includes("الرياض"), "mcp read_document");
const ma = await rpc("tools/call", { name: "ask_library", arguments: { question: "ما مصادر الطاقة المتجددة في السعودية؟" } });
const ans = ma.body?.result?.structuredContent;
ok(ans?.status === "done" && ans.citations.length > 0, `mcp ask_library → ${ans?.status}: ${ans?.answer?.slice(0, 60)}`);
const denied = await rpc("tools/call", { name: "add_document", arguments: { text: "x" } });
ok(denied.status === 403 || denied.body?.error || denied.body?.result?.isError, `write tool refused without scope (${denied.status})`);
const noTok = await fetch(`${BASE}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ path: "documents:list", args: {} }) });
const ntb = (await noTok.json().catch(() => ({}))) as any;
ok(ntb.status !== "success", `MCP key refused at /api/query (${noTok.status})`);

console.log(fails.length ? `\n${fails.length} FAILED:\n- ${fails.join("\n- ")}` : "\nALL PASSED");
process.exit(fails.length ? 1 : 0);
