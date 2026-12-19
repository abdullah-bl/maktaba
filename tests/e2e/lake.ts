// End-to-end check of the data-lake backend over HTTP and MCP. Not part of `bun test`: it starts
// its own processes on a throwaway data folder and stops them at the end —
//   fake worker :8798, fake LLM :1236, REST fake :8799, backend :8791 (127.0.0.1 only).
//   bun tests/e2e/lake.ts            (E2E_KEEP=1 leaves everything running)
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeSqliteFixture } from "../fixtures/sqlite-fixture";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const TMP = process.env.E2E_TMP ?? "/tmp/claude-1000/maktaba-lake-test";
const DATA = join(TMP, "data");
const DB = join(TMP, "lake.sqlite");
const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const WORKER = 8798;
const LLM = 1236;
const REST = 8799;

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
makeSqliteFixture(DB);

const procs: Bun.Subprocess[] = [];
const spawn = (cmd: string[], env: Record<string, string> = {}, name = cmd.join(" ")) => {
  const p = Bun.spawn(cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdout: Bun.file(join(TMP, `${name}.log`)), stderr: Bun.file(join(TMP, `${name}.err.log`)) });
  procs.push(p);
  return p;
};
const stopAll = () => {
  if (process.env.E2E_KEEP) return;
  for (const p of procs) p.kill();
};
process.on("exit", stopAll);

const fails: string[] = [];
let passed = 0;
const ok = (cond: unknown, what: string) => {
  console.log(`${cond ? "✓" : "✗"} ${what}`);
  if (cond) passed++;
  else fails.push(what);
};

async function fn<T = any>(kind: "query" | "mutation" | "action", path: string, args: object = {}): Promise<T> {
  const r = await fetch(`${BASE}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, args }) });
  const b = (await r.json()) as any;
  if (b.status !== "success") throw Object.assign(new Error(`${path}: ${b.errorData?.message ?? b.errorMessage}`), { data: b.errorData });
  return b.value;
}
async function expectErr(p: Promise<unknown>, code: string, what: string) {
  try {
    await p;
    ok(false, `${what} (no error)`);
  } catch (e: any) {
    ok(e.data?.code === code, `${what} → ${e.data?.code ?? e.message}`);
  }
}
const wait = async <T>(f: () => Promise<T>, done: (v: T) => boolean, ms = 60_000): Promise<T> => {
  const end = Date.now() + ms;
  let v = await f();
  while (!done(v) && Date.now() < end) {
    await Bun.sleep(300);
    v = await f();
  }
  return v;
};
const waitUp = async (url: string, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch {}
    await Bun.sleep(200);
  }
  return false;
};

async function mcp(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}
let rpcId = 0;
const tool = async (name: string, args: object = {}) => {
  const r = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
  return r.json.result as { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };
};

const runDone = (sourceId: string) => wait(() => fn("query", "sources:get", { id: sourceId }), (s: any) => s.status !== "syncing" && s.lastRun && s.lastRun.status !== "running", 60_000);
const processed = () => wait(() => fn("query", "lake:overview"), (o: any) => o.totals.pending === 0, 90_000);

try {
  // ---------------------------------------------------------------- processes
  spawn(["bun", "tests/fakes/fake-worker.ts", String(WORKER)], { WORKER_TOKEN: "" }, "fake-worker");
  spawn(["bun", "tests/fakes/fake-llm.ts", String(LLM)], {}, "fake-llm");
  spawn(["bun", "tests/fixtures/rest-fake.ts", String(REST)], { REST_FAKE_KEY: "e2e-secret" }, "rest-fake");
  ok(await waitUp(`http://127.0.0.1:${WORKER}/health`), "fake worker up on :8798");
  spawn(["bunx", "onebase", "serve", "--host", "127.0.0.1", "--port", String(PORT), "--data", DATA], {
    WORKER_URL: `http://127.0.0.1:${WORKER}`,
    WORKER_TOKEN: "",
    LAKE_SECRET_E2E_KEY: "e2e-secret",
    LLM_DEFAULT_MODEL: "fake/librarian-1",
    LLM_PROVIDERS: JSON.stringify([{ id: "fake", label: "Fake", baseUrl: `http://127.0.0.1:${LLM}/v1`, models: [{ id: "fake/librarian-1" }] }]),
  }, "backend");
  ok(await waitUp(`${BASE}/api/health`, 30_000), "backend up on 127.0.0.1:8791");

  // ---------------------------------------------------------------- settings & system
  await fn("mutation", "settings:set", { labelThreshold: 0.12, semanticLinkThreshold: 0.35 });
  const st = await fn("query", "settings:get");
  ok(st.labelThreshold === 0.12 && st.embeddingModels.includes("embeddinggemma"), `settings ${JSON.stringify(st)}`);
  await expectErr(fn("mutation", "settings:set", { labelThreshold: 2 }), "bad_request", "threshold > 1 refused");
  const secrets = await fn("query", "sources:secrets");
  ok(secrets.names.includes("LAKE_SECRET_E2E_KEY") && !JSON.stringify(secrets).includes("e2e-secret"), `secrets lists names only: ${secrets.names}`);
  await fn("action", "system:checkNow");
  const sys = await fn("query", "system:status");
  ok(sys.worker.ok && sys.mcp.url === `${BASE}/mcp` && sys.mcp.stdio.includes("scripts/mcp-stdio.ts"), `system:status worker ok, mcp ${sys.mcp.url}, queues ${JSON.stringify(sys.queues)}`);

  // ---------------------------------------------------------------- sqlite
  const sqliteCfg = { path: DB, tables: [{ name: "customers", idColumn: "id" }, { name: "orders", idColumn: "id", updatedColumn: "updated_at" }] };
  const t = await fn("action", "sources:test", { kind: "sqlite", config: sqliteCfg });
  const tc = t.datasets.find((d: any) => d.key === "customers");
  ok(t.ok && t.datasets.length === 2 && tc.estimatedCount === 20 && tc.sample.length === 5, `sources:test sqlite → ${t.datasets.map((d: any) => `${d.key}:${d.estimatedCount}`)}`);
  const badQ = await fn("action", "sources:test", { kind: "sqlite", config: { path: DB, tables: [{ name: "x", idColumn: "id", query: "DELETE FROM customers" }] } });
  ok(!badQ.ok && /SELECT/.test(badQ.error), `non-SELECT query refused: ${badQ.error}`);
  await expectErr(fn("mutation", "sources:create", { name: "bad", kind: "sqlite", config: { path: DB, tables: [{ name: "c", idColumn: "id", query: "select 1; drop table customers" }] } }), "bad_request", "create with two statements refused");
  await expectErr(fn("mutation", "sources:create", { name: "pg", kind: "postgres", config: { tables: [{ name: "t", idColumn: "id" }] }, secretRef: "DB_URL" }), "bad_request", "secretRef without LAKE_SECRET_ prefix refused");
  const sq = await fn("mutation", "sources:create", { name: "متجر التمور", kind: "sqlite", config: sqliteCfg, schedule: { everyMinutes: 60 } });
  const again = await fn("mutation", "sources:sync", { id: sq.id });
  const sqs = await runDone(sq.id);
  ok(sqs.lastRun.id === again.runId, "sync while syncing returns the running run (no second run)");
  ok(sqs.lastRun.status === "ok" && sqs.lastRun.counts.added === 70 && sqs.lastRun.counts.seen === 70, `sqlite first sync counts ${JSON.stringify(sqs.lastRun.counts)}`);
  const runsNow = await fn("query", "sources:runs", { id: sq.id });
  ok(runsNow.length === 1, `one run recorded (${runsNow.length})`);
  const customers = sqs.datasets.find((d: any) => d.key === "customers");
  const orders = sqs.datasets.find((d: any) => d.key === "orders");
  const role = (d: any, n: string) => d.schema.find((f: any) => f.name === n)?.role;
  const type = (d: any, n: string) => d.schema.find((f: any) => f.name === n)?.type;
  ok(role(customers, "id") === "id" && role(customers, "name") === "title" && role(customers, "city") === "category" && role(customers, "notes") === "text" && type(customers, "joined_at") === "date", `customers schema roles ${customers.schema.map((f: any) => `${f.name}:${f.type}/${f.role}`).join(" ")}`);
  ok(type(orders, "total") === "number" && role(orders, "status") === "category" && role(orders, "updated_at") === "date", `orders schema ${orders.schema.map((f: any) => `${f.name}:${f.type}/${f.role}`).join(" ")}`);
  ok(customers.mapping.titleField === "name" && customers.mapping.textFields.includes("notes"), `customers mapping ${JSON.stringify(customers.mapping)}`);
  ok(orders.cursor === "2026-01-03T02:00:00.000Z", `orders cursor = max updated_at (${orders.cursor})`);
  ok(sqs.nextRunAt > Date.now(), "scheduled source has nextRunAt");

  // ---------------------------------------------------------------- other source kinds
  const fo = await fn("mutation", "sources:create", { name: "مجلد الملاحظات", kind: "folder", config: { path: join(ROOT, "tests/fixtures/folder"), recursive: true } });
  const ur = await fn("mutation", "sources:create", { name: "دليل أبها", kind: "url", config: { urls: [`http://127.0.0.1:${REST}/page/1`] } });
  const memTest = await fn("action", "sources:test", { kind: "rest_api", config: { url: `http://127.0.0.1:${REST}/api/members`, method: "GET", headers: { "x-api-key": "{{secret}}" }, itemsPath: "data.items", idField: "id", pagination: { type: "page", param: "page", sizeParam: "per_page", size: 7 } }, secretRef: "LAKE_SECRET_E2E_KEY" });
  ok(memTest.ok && memTest.datasets[0].sample.length === 5, `sources:test rest_api with secret header → ${memTest.ok ? "ok" : memTest.error}`);
  const noKey = await fn("action", "sources:test", { kind: "rest_api", config: { url: `http://127.0.0.1:${REST}/api/members`, method: "GET", itemsPath: "data.items", idField: "id", pagination: { type: "none" } } });
  ok(!noKey.ok && /401/.test(noKey.error), `rest_api without secret → ${noKey.error}`);
  const mem = await fn("mutation", "sources:create", { name: "أعضاء النادي", kind: "rest_api", secretRef: "LAKE_SECRET_E2E_KEY", config: { url: `http://127.0.0.1:${REST}/api/members`, method: "GET", headers: { "x-api-key": "{{secret}}" }, itemsPath: "data.items", idField: "id", pagination: { type: "page", param: "page", sizeParam: "per_page", size: 7 } } });
  const ev = await fn("mutation", "sources:create", { name: "الفعاليات", kind: "rest_api", config: { url: `http://127.0.0.1:${REST}/api/events`, method: "GET", itemsPath: "events", idField: "id", pagination: { type: "cursor", param: "cursor", cursorPath: "next" }, incrementalField: "updated_at", incrementalParam: "since" } });
  const ln = await fn("mutation", "sources:create", { name: "قائمة مرتبطة", kind: "rest_api", config: { url: `http://127.0.0.1:${REST}/api/linked?p=1`, method: "GET", itemsPath: "", idField: "id", pagination: { type: "link_header" } } });
  const up = await fn("mutation", "sources:create", { name: "رفع يدوي", kind: "upload", config: {} });
  for (const [id, name, n] of [[fo.id, "folder", 4], [ur.id, "url", 1], [mem.id, "rest page", 20], [ev.id, "rest cursor", 12], [ln.id, "rest link_header", 20]] as const) {
    const s = await runDone(id);
    ok(s.lastRun.status === "ok" && s.lastRun.counts.added === n, `${name} sync: ${s.lastRun.status} ${JSON.stringify(s.lastRun.counts)}${s.lastRun.error ? ` ${s.lastRun.error}` : ""}`);
  }
  // upload: a file and a text note
  const uploadUrl = await fn<string>("mutation", "files:generateUploadUrl");
  const md = "# المكتبة الرقمية\n\nمستودع بيانات محلي يجمع الملفات وقواعد البيانات والواجهات البرمجية في مكان واحد للبحث بالعربية.";
  const upRes = await fetch(uploadUrl.startsWith("http") ? uploadUrl : `${BASE}${uploadUrl}`, { method: "POST", headers: { "content-type": "text/markdown" }, body: md });
  const { storageId } = (await upRes.json()) as any;
  const fileRec = await fn("mutation", "files:add", { sourceId: up.id, storageId, filename: "المكتبة-الرقمية.md", mimeType: "text/markdown" });
  const note = await fn("mutation", "files:addText", { sourceId: up.id, title: "ملاحظة اجتماع", text: "اتفق الفريق على ربط قاعدة بيانات المتجر بالمكتبة وتصنيف الطلبات الملغاة أسبوعيًا.", fields: { owner: "سارة" } });
  await expectErr(fn("mutation", "files:addText", { sourceId: sq.id, title: "x", text: "y" }), "bad_request", "addText into a non-upload source refused");
  const ov = await processed();
  ok(ov.totals.pending === 0 && ov.totals.errors === 0, `all processed: ${JSON.stringify(ov.totals)}`);
  const fileDetail = await fn("query", "records:get", { id: fileRec.recordId });
  ok(fileDetail.status === "ready" && fileDetail.chunkCount > 0 && !!fileDetail.fileUrl && fileDetail.title === "المكتبة الرقمية", `uploaded file ready: "${fileDetail.title}" ${fileDetail.chunkCount} chunks, fileUrl ${!!fileDetail.fileUrl}`);
  const noteDetail = await fn("query", "records:get", { id: note.recordId });
  ok(noteDetail.status === "ready" && noteDetail.fields.owner === "سارة" && noteDetail.datasetName === "الملاحظات", `note ready in «${noteDetail.datasetName}»`);
  const folderDs = (await fn("query", "datasets:list", { sourceId: fo.id }))[0];
  ok(folderDs.kind === "documents" && folderDs.recordCount === 4 && folderDs.embeddedCount === 4, `folder dataset documents: ${folderDs.recordCount} records, ${folderDs.embeddedCount} embedded`);
  const page = (await fn("query", "datasets:records", { id: (await fn("query", "datasets:list", { sourceId: ur.id }))[0].id })).items[0];
  ok(page?.title === "دليل السفر إلى أبها", `url page title from <title>: ${page?.title}`);

  // ---------------------------------------------------------------- incremental re-sync
  const r2 = await fn("mutation", "sources:sync", { id: sq.id });
  const s2 = await runDone(sq.id);
  ok(s2.lastRun.id === r2.runId && s2.lastRun.counts.added === 0 && s2.lastRun.counts.updated === 0 && s2.lastRun.counts.unchanged === 20 && s2.lastRun.counts.seen === 20, `re-sync unchanged: ${JSON.stringify(s2.lastRun.counts)} (orders incremental: 0 read)`);
  const db = new Database(DB);
  db.run("UPDATE orders SET status = 'مسترجع', updated_at = '2026-06-01T00:00:00.000Z' WHERE id IN (3, 4)");
  db.run("UPDATE customers SET name = 'أحمد القحطاني (مميز)' WHERE id = 1");
  db.run("DELETE FROM customers WHERE id = 20");
  db.run("INSERT INTO orders VALUES (51, 2, 'زعفران', 2, 99.5, 'مكتمل', '2026-06-02T00:00:00.000Z')");
  db.close();
  await fn("mutation", "sources:sync", { id: sq.id });
  const s3 = await runDone(sq.id);
  ok(s3.lastRun.counts.updated === 3 && s3.lastRun.counts.added === 1 && s3.lastRun.counts.removed === 1 && s3.lastRun.counts.unchanged === 18, `changes picked up: ${JSON.stringify(s3.lastRun.counts)}`);
  const c3 = s3.datasets.find((d: any) => d.key === "customers");
  const o3 = s3.datasets.find((d: any) => d.key === "orders");
  ok(c3.recordCount === 19 && o3.recordCount === 51 && o3.cursor === "2026-06-02T00:00:00.000Z", `counts after removal: customers ${c3.recordCount}, orders ${o3.recordCount}, cursor ${o3.cursor}`);
  await processed();
  const gone = await fn("query", "datasets:records", { id: c3.id, where: { id: 20 } });
  ok(gone.items.length === 0, "removed customer is not listed");
  const ahmad = (await fn("query", "datasets:records", { id: c3.id, where: { id: 1 } })).items[0];
  ok(ahmad?.title === "أحمد القحطاني (مميز)" && ahmad.status === "ready", `updated row re-processed: ${ahmad?.title} (${ahmad?.status})`);
  await fetch(`http://127.0.0.1:${REST}/admin/touch?id=3`, { method: "POST" });
  await fn("mutation", "sources:sync", { id: ev.id });
  const e2 = await runDone(ev.id);
  ok(e2.lastRun.counts.seen === 1 && e2.lastRun.counts.updated === 1 && e2.lastRun.counts.removed === 0, `rest incremental (since=cursor): ${JSON.stringify(e2.lastRun.counts)}`);

  // ---------------------------------------------------------------- dataset links
  const ov2 = await wait(() => fn("query", "lake:overview"), (o: any) => o.datasetLinks.some((l: any) => l.kind === "field" && l.fromField === "customer_id"), 20_000);
  const fl = ov2.datasetLinks.find((l: any) => l.kind === "field" && l.fromDatasetId === o3.id && l.toDatasetId === c3.id);
  ok(fl && fl.fromField === "customer_id" && fl.toField === "id" && fl.score >= 0.9, `field link orders.customer_id → customers.id (score ${fl?.score}, ${fl?.count} values)`);
  ok(!ov2.datasetLinks.some((l: any) => l.kind === "field" && l.fromField === "quantity"), "no false field link from orders.quantity");
  const dsGet = await fn("query", "datasets:get", { id: c3.id });
  ok(dsGet.links.some((l: any) => l.kind === "field"), `datasets:get links: ${dsGet.links.map((l: any) => l.kind)}`);
  console.log(`  dataset links: ${ov2.datasetLinks.map((l: any) => `${l.kind}:${l.fromField ?? ""}→${l.toField ?? ""}(${l.count})`).join(", ")}`);

  // ---------------------------------------------------------------- query records
  const riyadh = await fn("query", "datasets:records", { id: c3.id, where: { city: "الرياض" }, sort: { field: "name", dir: "asc" } });
  ok(riyadh.items.length === 3 && riyadh.items.every((r: any) => r.fields.city === "الرياض"), `where city=الرياض → ${riyadh.items.length}: ${riyadh.items.map((r: any) => r.title).join("، ")}`);
  const big = await fn("query", "datasets:records", { id: o3.id, where: { total: { op: "gt", value: 300 } }, sort: { field: "total", dir: "desc" }, limit: 5 });
  ok(big.items.length > 0 && big.items.every((r: any) => r.fields.total > 300) && big.items[0].fields.total >= big.items.at(-1).fields.total, `where total>300 sorted desc → first ${big.items[0]?.fields.total}`);
  const pg1 = await fn("query", "datasets:records", { id: o3.id, limit: 20 });
  const pg2 = await fn("query", "datasets:records", { id: o3.id, limit: 20, cursor: pg1.nextCursor });
  ok(pg1.items.length === 20 && pg2.items.length === 20 && pg1.nextCursor && !pg2.items.some((x: any) => pg1.items.some((y: any) => y.id === x.id)), "cursor paging returns disjoint pages");

  // ---------------------------------------------------------------- related
  const order3 = (await fn("query", "datasets:records", { id: o3.id, where: { id: 3 } })).items[0];
  const rel = await fn("query", "records:related", { id: order3.id });
  const relCustomer = rel.items.find((x: any) => x.kind === "field" && x.record.datasetId === c3.id);
  ok(relCustomer && relCustomer.record.fields.id === order3.fields.customer_id, `order 3 → its customer via field link: ${relCustomer?.record.title} (${relCustomer?.why})`);
  const relC = await fn("query", "records:related", { id: ahmad.id, limit: 50 });
  const theirOrders = relC.items.filter((x: any) => x.kind === "field" && x.record.datasetId === o3.id);
  ok(theirOrders.length > 0 && theirOrders.every((x: any) => x.record.fields.customer_id === 1), `customer 1 → ${theirOrders.length} orders (reverse field link)`);
  ok(relC.items.some((x: any) => x.kind === "entity"), `customer has entity-related records (shared city): ${relC.items.filter((x: any) => x.kind === "entity").length}`);

  // ---------------------------------------------------------------- search
  const sr = await fn("action", "search:run", { q: "محطة سدير للطاقة الشمسية" });
  ok(sr.hits[0]?.title.includes("الطاقة") && sr.models.includes("embeddinggemma") && sr.degraded.length === 0, `search → "${sr.hits[0]?.title}" [${sr.hits[0]?.datasetName}] score ${sr.hits[0]?.score}, models ${sr.models}, ${sr.latencyMs} ms`);
  ok(sr.hits[0]?.highlights.length > 0 && sr.hits[0]?.snippet.length <= 400, "hit has snippet and highlights");
  const sr2 = await fn("action", "search:run", { q: "الرياض", datasetIds: [c3.id] });
  ok(sr2.hits.length > 0 && sr2.hits.every((h: any) => h.datasetId === c3.id), `search scoped to customers → ${sr2.hits.length} hits`);
  const sr3 = await fn("action", "search:run", { q: "ندوة الذكاء الاصطناعي" });
  ok(sr3.hits.some((h: any) => h.datasetName === "events" || h.title.includes("فعالية")), `REST records searchable → ${sr3.hits[0]?.title}`);
  await expectErr(fn("action", "search:run", { q: "   " }), "bad_request", "empty search refused");

  // ---------------------------------------------------------------- labels & classification
  const lab = await fn("mutation", "labels:create", { name: "طاقة متجددة", description: "الطاقة الشمسية والرياح والطاقة المتجددة في المملكة" });
  await expectErr(fn("mutation", "labels:create", { name: "طاقة  متجددة" }), "bad_request", "duplicate label (normalised) refused");
  const labs = await wait(() => fn("query", "labels:list"), (l: any) => l.find((x: any) => x.id === lab.id)?.suggestedCount > 0, 30_000);
  const L = labs.find((x: any) => x.id === lab.id);
  ok(L.suggestedCount > 0, `classification suggested «${L.name}» for ${L.suggestedCount} records`);
  const solar = sr.hits[0];
  const solarRec = await fn("query", "records:get", { id: solar.recordId });
  const sug = solarRec.labels.find((x: any) => x.labelId === lab.id);
  ok(sug && sug.status === "suggested" && sug.origin === "auto", `solar document got suggestion (score ${sug?.score})`);
  if (sug) await fn("mutation", "labels:review", { recordLabelId: sug.id, accept: true });
  const lab2 = await fn("mutation", "labels:create", { name: "عملاء مميزون" });
  await fn("mutation", "labels:assign", { recordId: ahmad.id, labelId: lab2.id });
  const byLabel = await fn("query", "datasets:records", { id: c3.id, where: { labelId: lab2.id } });
  ok(byLabel.items.length === 1 && byLabel.items[0].labels.includes("عملاء مميزون"), "labels:assign + filter by labelId");
  const after = await fn("query", "labels:list");
  ok(after.find((x: any) => x.id === lab.id).acceptedCount === 1, "accepted suggestion counted");
  await fn("mutation", "labels:reclassify", {});
  await Bun.sleep(1500);
  const kept = await fn("query", "records:get", { id: solar.recordId });
  ok(kept.labels.find((x: any) => x.labelId === lab.id)?.status === "accepted", "reclassify keeps accepted labels");
  const tax = await fn("action", "labels:suggestTaxonomy", { datasetId: o3.id });
  ok(tax.suggestions.length === 3 && tax.suggestions[0].name, `suggestTaxonomy (fake LLM) → ${tax.suggestions.map((s: any) => s.name).join("، ")}`);
  const searchByLabel = await fn("action", "search:run", { q: "الطاقة", labelIds: [lab.id] });
  ok(searchByLabel.hits.length > 0 && searchByLabel.hits.every((h: any) => h.recordId !== ahmad.id), `search filtered by label → ${searchByLabel.hits.length}`);

  // ---------------------------------------------------------------- dataset edits survive re-inference
  await fn("mutation", "datasets:update", { id: o3.id, name: "الطلبات", fieldRoles: { product: "title" } });
  await processed();
  await fn("mutation", "sources:sync", { id: sq.id });
  await runDone(sq.id);
  const o4 = await fn("query", "datasets:get", { id: o3.id });
  ok(o4.name === "الطلبات" && role(o4, "product") === "title" && o4.mapping.titleField === "product", `edits survive re-sync: name ${o4.name}, title field ${o4.mapping.titleField}`);
  const o4rec = (await wait(() => fn("query", "datasets:records", { id: o3.id, where: { id: 51 } }), (p: any) => p.items[0]?.title === "زعفران", 30_000)).items[0];
  ok(o4rec.title === "زعفران", `records re-titled from the new mapping: ${o4rec.title}`);

  // ---------------------------------------------------------------- overview
  const ov3 = await fn("query", "lake:overview");
  ok(ov3.totals.sources === 7 && ov3.totals.datasets === 9 && ov3.totals.chunks > 0 && ov3.labels.length > 0 && ov3.recentRuns.length === 10, `overview totals ${JSON.stringify(ov3.totals)}`);

  // ---------------------------------------------------------------- MCP over HTTP
  const init = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
  ok(init.status === 200 && init.json.result.protocolVersion === "2025-06-18" && init.json.result.serverInfo.name === "maktaba" && init.json.result.instructions.includes("describe_lake"), `MCP initialize → ${init.json.result?.serverInfo?.name} ${init.json.result?.protocolVersion}`);
  const notif = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  ok(notif.status === 202, `notifications/initialized → ${notif.status}`);
  const tl = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" });
  const names = tl.json.result.tools.map((x: any) => x.name);
  const want = ["describe_lake", "list_datasets", "get_dataset_schema", "search", "query_records", "get_record", "read_record", "get_related", "list_labels", "add_record", "label_record", "sync_source"];
  ok(want.every((w) => names.includes(w)) && names.length === 12 && tl.json.result.tools.every((x: any) => x.annotations && x.inputSchema?.type === "object"), `tools/list → ${names.length} tools with annotations`);
  const pr = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "prompts/get", params: { name: "how_to_use_maktaba" } });
  ok(pr.json.result.messages[0].content.text.includes("[record:"), "prompts/get how_to_use_maktaba");
  ok((await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "ping" })).json.result !== undefined, "ping");
  const dl = await tool("describe_lake");
  ok(!dl.isError && dl.structuredContent.datasets.length === 9 && dl.structuredContent.datasetLinks.some((l: any) => l.kind === "field" && l.from === "الطلبات" && l.to === "customers") && JSON.parse(dl.content[0]!.text).totals, `describe_lake → ${dl.structuredContent.datasets.length} datasets, link الطلبات→customers`);
  const ms = await tool("search", { query: "قرية رجال ألمع" });
  ok(!ms.isError && ms.structuredContent.hits[0]?.title === "دليل السفر إلى أبها", `MCP search → ${ms.structuredContent.hits[0]?.title}`);
  const qr = await tool("query_records", { datasetId: c3.id, where: { city: "جدة" }, limit: 2 });
  ok(!qr.isError && qr.structuredContent.items.length === 2 && qr.structuredContent.nextCursor, `MCP query_records → ${qr.structuredContent.items.map((r: any) => r.title)}`);
  const sch = await tool("get_dataset_schema", { datasetId: c3.id });
  ok(sch.structuredContent.fields.some((f: any) => f.name === "city" && f.role === "category"), "MCP get_dataset_schema");
  const rr = await tool("read_record", { recordId: solar.recordId });
  ok(rr.structuredContent.chunks.length > 0 && rr.structuredContent.total >= 1, `MCP read_record → ${rr.structuredContent.total} chunks`);
  const gr = await tool("get_related", { recordId: order3.id });
  ok(gr.structuredContent.items.some((x: any) => x.kind === "field"), "MCP get_related");
  const ar = await tool("add_record", { title: "خلاصة وكيل", text: "أكثر مدينة فيها عملاء هي جدة، وأكثر منتج طلبًا هو التمر السكري.", fields: { agent: "e2e" } });
  ok(!ar.isError && ar.structuredContent.recordId && ar.structuredContent.sourceId, "MCP add_record without sourceId");
  const srcs = await fn("query", "sources:list");
  const agentSrc = srcs.find((x: any) => x.name === "ملاحظات الوكلاء");
  ok(agentSrc?.kind === "upload" && agentSrc.id === ar.structuredContent.sourceId, "add_record created the «ملاحظات الوكلاء» upload source");
  const ar2 = await tool("add_record", { title: "خلاصة ثانية", text: "ملاحظة ثانية من الوكيل." });
  ok(ar2.structuredContent.sourceId === agentSrc.id, "second add_record reuses the agent source");
  await wait(() => fn("query", "records:get", { id: ar.structuredContent.recordId }), (r: any) => r.status === "ready", 20_000);
  const found = await tool("search", { query: "أكثر منتج طلبًا التمر السكري" });
  ok(found.structuredContent.hits.some((h: any) => h.recordId === ar.structuredContent.recordId), "agent's record is searchable");
  const lr = await tool("label_record", { recordId: ar.structuredContent.recordId, labelId: lab2.id });
  ok(!lr.isError, "MCP label_record");
  const ss = await tool("sync_source", { sourceId: mem.id });
  ok(!ss.isError && ss.structuredContent.runId, "MCP sync_source");
  const run = await wait(() => fn("query", "sources:run", { runId: ss.structuredContent.runId }), (r: any) => r.status !== "running", 20_000);
  ok(run.trigger === "mcp" && run.status === "ok" && run.counts.unchanged === 20, `run from MCP: trigger ${run.trigger}, ${JSON.stringify(run.counts)}`);
  const bad = await tool("get_record", { recordId: "nope" });
  ok(bad.isError === true, `bad id → isError: ${bad.content[0]?.text.split("\n")[0]!.slice(0, 80)}`);
  const unknown = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "drop_everything", arguments: {} } });
  ok(unknown.json.error?.code === -32602, "unknown tool → JSON-RPC error");
  const evil = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }, { origin: "http://evil.example" });
  ok(evil.status === 403, `Origin http://evil.example → ${evil.status}`);
  const local = await mcp({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }, { origin: "http://localhost:5173" });
  ok(local.status === 200, `Origin http://localhost:5173 → ${local.status}`);
  const getMcp = await fetch(`${BASE}/mcp`);
  ok(getMcp.status === 405, `GET /mcp → ${getMcp.status}`);

  // ---------------------------------------------------------------- MCP via the stdio bridge
  const bridge = Bun.spawn(["bun", "scripts/mcp-stdio.ts"], { cwd: ROOT, env: { ...process.env, MAKTABA_URL: BASE }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  procs.push(bridge);
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-e2e", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "describe_lake", arguments: {} } },
  ];
  for (const l of lines) bridge.stdin.write(`${JSON.stringify(l)}\n`);
  bridge.stdin.end();
  const out = (await new Response(bridge.stdout).text()).trim().split("\n").map((l) => JSON.parse(l));
  ok(out.length === 3 && out[0].id === 1 && out[0].result.serverInfo.name === "maktaba" && out[1].result.tools.length === 12 && out[2].result.structuredContent.totals.sources === 8, `stdio bridge → ${out.length} responses (ids ${out.map((o) => o.id)}), notification silent`);

  // ---------------------------------------------------------------- cancel & remove
  await fn("mutation", "sources:sync", { id: fo.id });
  await fn("mutation", "sources:cancel", { id: fo.id });
  const fc = await runDone(fo.id);
  ok(fc.status === "idle" && ["cancelled", "ok"].includes(fc.lastRun.status), `cancel → source ${fc.status}, run ${fc.lastRun.status}`);
  await fn("mutation", "sources:remove", { id: ur.id });
  await expectErr(fn("query", "sources:get", { id: ur.id }), "not_found", "removed source is gone");
  await Bun.sleep(500);
  const ov4 = await fn("query", "lake:overview");
  ok(ov4.datasets.every((d: any) => d.sourceId !== ur.id), "its datasets are gone");
  const srAfter = await fn("action", "search:run", { q: "قرية رجال ألمع" });
  ok(!srAfter.hits.some((h: any) => h.title === "دليل السفر إلى أبها"), "its records left the search index");

  // scheduler: a due source starts on the cron tick (every minute)
  await fn("mutation", "sources:update", { id: mem.id, schedule: { everyMinutes: 1 } });
  const before = (await fn("query", "sources:runs", { id: mem.id })).length;
  const sched = await wait(() => fn("query", "sources:runs", { id: mem.id }), (r: any) => r.length > before && r[0].trigger === "schedule", 130_000);
  ok(sched[0].trigger === "schedule", `cron started a scheduled run (trigger ${sched[0].trigger})`);
} catch (e) {
  ok(false, `crashed: ${(e as Error).stack ?? e}`);
} finally {
  console.log(`\n${passed} passed, ${fails.length} failed`);
  if (fails.length) console.log(`FAILED:\n- ${fails.join("\n- ")}`);
  stopAll();
  process.exit(fails.length ? 1 : 0);
}
