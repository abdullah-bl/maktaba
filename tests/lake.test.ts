// Unit tests for the data-lake libraries: SQL guards, Postgres read-only wrapper, REST helpers,
// schema inference, field-link detection, Where filters, chunking and the MCP protocol layer.
import { describe, expect, test } from "bun:test";
import { maxCursor, rowHash, stableStringify } from "../onebase/lib/connectors/common";
import { readOnly, READ_ONLY_PREAMBLE, postgresConnector } from "../onebase/lib/connectors/postgres";
import { buildHeaders, nextLink, restValidate } from "../onebase/lib/connectors/rest";
import { assertSelectOnly, cursorParam, pageQuery, validateTables } from "../onebase/lib/connectors/sql";
import { isSecretRef } from "../onebase/lib/env";
import { chunkText, inferFields, mappingFromSchema, mergeSchema, projectText } from "../onebase/lib/infer";
import { fieldLinks, nameHint } from "../onebase/lib/linking";
import { handleMessage, originAllowed, TOOLS } from "../onebase/lib/mcp";
import { applyWhere } from "../onebase/lib/where";

describe("SQL guard", () => {
  test("accepts single SELECT / WITH", () => {
    expect(assertSelectOnly("SELECT * FROM t;")).toBe("SELECT * FROM t");
    expect(assertSelectOnly("with x as (select 1) select * from x")).toContain("with");
    expect(assertSelectOnly("SELECT 'drop table; delete' AS s FROM t")).toContain("drop");
    expect(assertSelectOnly(`SELECT "update" FROM t -- delete`)).toContain('"update"');
  });
  test("refuses writes, multiple statements and session changes", () => {
    for (const q of ["DELETE FROM t", "select 1; drop table t", "UPDATE t SET a=1", "SELECT * INTO new_t FROM t", "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "set role admin", "pragma writable_schema=1", "SELECT pg_sleep(1); COMMIT", "COPY t TO '/tmp/x'", ""]) {
      expect(() => assertSelectOnly(q)).toThrow();
    }
  });
  test("page queries: incremental, ordered, parameterised", () => {
    const pg = pageQuery({ name: "public.orders", idColumn: "id", updatedColumn: "updated_at" }, "postgres", { cursor: "2026-01-01T00:00:00Z", limit: 200, offset: 400 });
    expect(pg.sql).toBe('SELECT * FROM "public"."orders" WHERE "updated_at" > $1::timestamptz ORDER BY "updated_at", "id" LIMIT 200 OFFSET 400');
    expect(pg.params).toEqual(["2026-01-01T00:00:00Z"]);
    const lite = pageQuery({ name: "o", idColumn: "id", updatedColumn: "v" }, "sqlite", { cursor: "42", limit: 10, offset: 0 });
    expect(lite.sql).toContain('WHERE "v" > ?');
    expect(lite.params).toEqual([42]);
    const full = pageQuery({ name: 'we"ird', idColumn: "id", query: "select * from x" }, "sqlite", { cursor: null, limit: 99999, offset: -5 });
    expect(full.sql).toBe('SELECT * FROM (select * from x) AS t ORDER BY "id" LIMIT 5000 OFFSET 0');
    expect(() => pageQuery({ name: "x", idColumn: "id", query: "delete from x" }, "postgres", { cursor: null, limit: 1, offset: 0 })).toThrow();
    expect(cursorParam("abc").cast).toBe("");
  });
  test("table specs are validated", () => {
    expect(validateTables([])).not.toBeNull();
    expect(validateTables([{ name: "a", idColumn: "id" }, { name: "a", idColumn: "id" }])).toContain("مكرر");
    expect(validateTables([{ name: "a", idColumn: "id", query: "drop table a" }])).not.toBeNull();
    expect(validateTables([{ name: "a", idColumn: "id", updatedColumn: "u" }])).toBeNull();
  });
});

describe("Postgres read-only wrapper", () => {
  test("every query runs after SET TRANSACTION READ ONLY and a statement timeout, inside begin()", async () => {
    const calls: string[] = [];
    const fake = {
      begin: async (fn: (tx: unknown) => Promise<unknown>) => {
        calls.push("BEGIN");
        const r = await fn({ unsafe: async (q: string, p?: unknown[]) => (calls.push(q + (p?.length ? ` ${JSON.stringify(p)}` : "")), [{ id: 1 }]) });
        calls.push("COMMIT");
        return r;
      },
    };
    const rows = await readOnly(fake as never, "SELECT * FROM t WHERE x > $1", [5]);
    expect(rows).toEqual([{ id: 1 }]);
    expect(calls).toEqual(["BEGIN", ...READ_ONLY_PREAMBLE, "SELECT * FROM t WHERE x > $1 [5]", "COMMIT"]);
    expect(READ_ONLY_PREAMBLE[0]).toBe("SET TRANSACTION READ ONLY");
    expect(READ_ONLY_PREAMBLE[1]).toMatch(/statement_timeout = \d+/);
  });
  test("needs a postgres:// secret", async () => {
    const it = postgresConnector.read({ tables: [{ name: "t", idColumn: "id" }] }, null, { cursors: {} });
    await expect(it.next()).rejects.toThrow("LAKE_SECRET_");
    const it2 = postgresConnector.read({ tables: [{ name: "t", idColumn: "id" }] }, "mysql://x", { cursors: {} });
    await expect(it2.next()).rejects.toThrow("postgres://");
  });
});

describe("REST helpers and secrets", () => {
  test("Link header next", () => {
    expect(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=9>; rel="last"')).toBe("https://a/x?page=2");
    expect(nextLink('<https://a/x?page=1>; rel="prev"')).toBeNull();
    expect(nextLink(null)).toBeNull();
  });
  test("secret goes into {{secret}} or Authorization", () => {
    const base = { url: "http://x", method: "GET" as const, itemsPath: "", idField: "id", pagination: { type: "none" as const } };
    expect(buildHeaders({ ...base, headers: { "x-api-key": "{{secret}}" } }, "s3cr3t")["x-api-key"]).toBe("s3cr3t");
    expect(buildHeaders(base, "Bearer t").authorization).toBe("Bearer t");
    expect(buildHeaders(base, null).authorization).toBeUndefined();
  });
  test("config validation", () => {
    expect(restValidate({ url: "ftp://x", method: "GET", itemsPath: "", idField: "id", pagination: { type: "none" } })).not.toBeNull();
    expect(restValidate({ url: "http://x", method: "GET", itemsPath: "", idField: "id", pagination: { type: "cursor" } })).toContain("cursorPath");
    expect(restValidate({ url: "http://x", method: "GET", itemsPath: "a.b", idField: "id", pagination: { type: "page", size: 10 } })).toBeNull();
    expect(restValidate({ url: "http://x", method: "GET", itemsPath: "", idField: "id", pagination: { type: "none" }, incrementalField: "u" })).not.toBeNull();
  });
  test("secretRef names", () => {
    expect(isSecretRef("LAKE_SECRET_DB")).toBe(true);
    for (const n of ["DB_URL", "LAKE_SECRET_", "lake_secret_x", "LAKE_SECRET_A B"]) expect(isSecretRef(n)).toBe(false);
  });
  test("hashing and cursors", () => {
    expect(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(rowHash({ a: 1, b: 2 })).toBe(rowHash({ b: 2, a: 1 }));
    expect(maxCursor("9", 10)).toBe("10");
    expect(maxCursor("2026-01-02", "2026-01-01")).toBe("2026-01-02");
    expect(maxCursor(null, null)).toBeNull();
  });
});

describe("schema inference", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    name: `عميل ${i + 1}`,
    city: ["الرياض", "جدة", "الدمام"][i % 3],
    bio: "نص طويل يصف العميل وتاريخه مع المتجر وطريقة تعامله مع الطلبات والتوصيل في المدينة.",
    created_at: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    active: i % 2 === 0,
    meta: { a: i },
    note: i % 5 ? null : "x",
  }));
  const f = inferFields(rows, { idField: "id" });
  const by = (n: string) => f.find((x) => x.name === n)!;
  test("types", () => {
    expect(by("id").type).toBe("number");
    expect(by("name").type).toBe("string");
    expect(by("bio").type).toBe("text");
    expect(by("created_at").type).toBe("date");
    expect(by("active").type).toBe("boolean");
    expect(by("meta").type).toBe("json");
    expect(by("note").nullable).toBe(true);
    expect(by("city").distinctCount).toBe(3);
    expect(by("city").samples.length).toBe(3);
  });
  test("roles and mapping", () => {
    expect(by("id").role).toBe("id");
    expect(by("name").role).toBe("title");
    expect(by("city").role).toBe("category");
    expect(by("bio").role).toBe("text");
    expect(by("created_at").role).toBe("date");
    expect(mappingFromSchema(f)).toEqual({ idField: "id", titleField: "name", textFields: ["bio"], dateField: "created_at" });
  });
  test("user role edits survive re-inference", () => {
    const merged = mergeSchema(f, { city: "title", name: null });
    expect(merged.find((x) => x.name === "city")!.role).toBe("title");
    expect(merged.find((x) => x.name === "name")!.role).toBeNull();
  });
  test("text projection includes short fields as facts", () => {
    const t = projectText(rows[0]!, mappingFromSchema(f), f);
    expect(t.startsWith("عميل 1")).toBe(true);
    expect(t).toContain("city: الرياض");
    expect(t).not.toContain("meta");
  });
});

describe("field links", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
  const customers = { datasetId: "c" as never, key: "customers", name: "customers", rows: 20, fields: [{ name: "id", role: "id" as const, type: "number" as const }, { name: "city", role: "category" as const, type: "string" as const }], values: { id: ids(20), city: ["الرياض", "جدة"] } };
  const events = { datasetId: "e" as never, key: "items", name: "events", rows: 12, fields: [{ name: "id", role: "id" as const, type: "number" as const }], values: { id: ids(12) } };
  const orders = { datasetId: "o" as never, key: "orders", name: "orders", rows: 50, fields: [{ name: "id", role: "id" as const, type: "number" as const }, { name: "customer_id", role: null, type: "number" as const }, { name: "quantity", role: null, type: "number" as const }], values: { id: ids(50), customer_id: ids(20), quantity: ["1", "2", "3", "4", "5"] } };
  test("orders.customer_id → customers.id, not quantity", () => {
    const l = fieldLinks(orders, customers);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ fromField: "customer_id", toField: "id", score: 1, count: 20 });
    expect(fieldLinks(customers, orders)).toHaveLength(0);
  });
  test("a generic id overlap with an unrelated dataset is not a link", () => {
    expect(fieldLinks(orders, events)).toHaveLength(0);
    expect(nameHint("customer_id", { key: "customers", name: "customers" }, "id")).toBe("strong");
    expect(nameHint("customer_id", { key: "items", name: "events" }, "id")).toBe("weak");
    expect(nameHint("quantity", { key: "customers", name: "customers" }, "id")).toBeNull();
  });
});

describe("Where filters", () => {
  const rows = [
    { fields: { city: "الرياض", total: 120, tags: ["أ", "ب"] }, status: "ready" },
    { fields: { city: "جدة", total: "80", tags: [] }, status: "error" },
    { fields: { city: "الدمام", total: 300 }, status: "ready" },
  ];
  test("ops", () => {
    expect(applyWhere(rows, { city: "الرياض" })).toHaveLength(1);
    expect(applyWhere(rows, { total: { op: "gt", value: 100 } })).toHaveLength(2);
    expect(applyWhere(rows, { total: { op: "lte", value: "80" } })).toHaveLength(1);
    expect(applyWhere(rows, { city: { op: "in", value: ["جدة", "الدمام"] } })).toHaveLength(2);
    expect(applyWhere(rows, { city: { op: "contains", value: "رياض" } })).toHaveLength(1);
    expect(applyWhere(rows, { tags: { op: "contains", value: "ب" } })).toHaveLength(1);
    expect(applyWhere(rows, { city: { op: "ne", value: "جدة" } })).toHaveLength(2);
    expect(applyWhere(rows, { status: "error" })).toHaveLength(1);
    expect(applyWhere(rows, { city: "الرياض", total: 120 })).toHaveLength(1);
  });
});

describe("chunking", () => {
  test("short text is one chunk; long text splits under 1,200 chars", () => {
    expect(chunkText("سطر واحد")).toHaveLength(1);
    expect(chunkText("   ")).toHaveLength(0);
    const long = Array.from({ length: 60 }, (_, i) => `هذه الجملة رقم ${i} في نص طويل جدًا عن المكتبة.`).join(" ");
    const c = chunkText(long);
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) expect(x.text.length).toBeLessThanOrEqual(1200);
    expect(c.map((x) => x.ordinal)).toEqual(c.map((_, i) => i));
  });
});

describe("MCP protocol", () => {
  const run = async (name: string, args: Record<string, unknown>) => {
    if (name === "get_record" && args.recordId === "bad") throw Object.assign(new Error("x"), { data: { code: "not_found", message: "السجل غير موجود." } });
    return { name, args };
  };
  test("initialize, list, notifications", async () => {
    const init = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, run)) as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toBeDefined();
    expect(init.result.instructions).toContain("describe_lake");
    const old = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }, run)) as any;
    expect(old.result.protocolVersion).toBe("2025-06-18");
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, run)).toBeNull();
    const list = (await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, run)) as any;
    expect(list.result.tools).toHaveLength(12);
    for (const t of TOOLS) {
      expect(t.annotations.readOnlyHint).toBeBoolean();
      expect(t.inputSchema.type).toBe("object");
    }
    expect(((await handleMessage({ jsonrpc: "2.0", id: 3, method: "nope" }, run)) as any).error.code).toBe(-32601);
  });
  test("tools/call: text + structuredContent; errors are isError results", async () => {
    const ok = (await handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search", arguments: { query: "الرياض" } } }, run)) as any;
    expect(ok.result.structuredContent).toEqual({ name: "search", args: { query: "الرياض" } });
    expect(JSON.parse(ok.result.content[0].text).name).toBe("search");
    const missing = (await handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search", arguments: {} } }, run)) as any;
    expect(missing.result.isError).toBe(true);
    const bad = (await handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_record", arguments: { recordId: "bad" } } }, run)) as any;
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toContain("السجل غير موجود");
  });
  test("origin guard", () => {
    expect(originAllowed(null)).toBe(true);
    expect(originAllowed("http://localhost:5173")).toBe(true);
    expect(originAllowed("http://127.0.0.1:8791")).toBe(true);
    expect(originAllowed("http://app.localhost")).toBe(true);
    expect(originAllowed("http://evil.example")).toBe(false);
    expect(originAllowed("http://localhost.evil.example")).toBe(false);
    expect(originAllowed("null")).toBe(false);
  });
});
