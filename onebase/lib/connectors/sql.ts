// SQL guards and query building shared by the sqlite and postgres connectors.
// A TableSpec.query must be one SELECT (or WITH … SELECT); nothing that writes, locks or changes
// session state gets through. The database is also opened read-only (SQLite) or every statement
// runs in a READ ONLY transaction (Postgres), so this check is the second line, not the only one.
import type { TableSpec } from "../types";

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|attach|detach|pragma|copy|vacuum|reindex|replace|merge|call|exec|execute|do|set|reset|lock|into|listen|notify|load|begin|commit|rollback|savepoint|analyze|refresh|cluster|comment|security|prepare|deallocate|discard)\b/i;

/** The query with string literals, quoted identifiers and comments blanked out. */
function stripLiterals(q: string): string {
  return q
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''");
}

/** Throws (Arabic message) unless `query` is a single read-only SELECT. Returns it without a trailing ";". */
export function assertSelectOnly(query: string): string {
  const q = query.trim().replace(/;\s*$/, "").trim();
  if (!q) throw new Error("الاستعلام فارغ.");
  const bare = stripLiterals(q);
  if (bare.includes(";")) throw new Error("يُسمح باستعلام واحد فقط (بلا فاصلة منقوطة).");
  if (!/^\s*(select|with)\b/i.test(bare)) throw new Error("يُسمح باستعلامات SELECT فقط.");
  const bad = bare.match(FORBIDDEN);
  if (bad) throw new Error(`الكلمة «${bad[1]}» غير مسموحة: الاستعلامات للقراءة فقط.`);
  return q;
}

export function quoteIdent(name: string): string {
  if (!name || name.length > 128 || /[\u0000]/.test(name)) throw new Error(`اسم غير صالح: ${name}`);
  return `"${name.replace(/"/g, '""')}"`;
}

/** A table name may be "schema.table" for Postgres. */
export function quoteTable(name: string): string {
  return name.split(".").map(quoteIdent).join(".");
}

export type Dialect = "sqlite" | "postgres";

export function baseOf(spec: TableSpec): string {
  return spec.query ? `(${assertSelectOnly(spec.query)}) AS t` : quoteTable(spec.name);
}

/** Cursor values: numbers as numbers, the rest as strings (Postgres casts ISO dates). */
export function cursorParam(cursor: string): { value: string | number; cast: string } {
  if (/^-?\d+(\.\d+)?$/.test(cursor.trim())) return { value: Number(cursor), cast: "" };
  if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(cursor.trim())) return { value: cursor, cast: "::timestamptz" };
  return { value: cursor, cast: "" };
}

/** One page of rows: incremental (`updatedColumn > cursor`, oldest first) or full (ordered by id). */
export function pageQuery(spec: TableSpec, dialect: Dialect, opts: { cursor: string | null; limit: number; offset: number }): { sql: string; params: unknown[] } {
  const base = baseOf(spec);
  const params: unknown[] = [];
  let where = "";
  if (spec.updatedColumn && opts.cursor !== null) {
    const c = cursorParam(opts.cursor);
    params.push(c.value);
    where = ` WHERE ${quoteIdent(spec.updatedColumn)} > ${dialect === "postgres" ? `$1${c.cast}` : "?"}`;
  }
  const order = spec.updatedColumn ? `${quoteIdent(spec.updatedColumn)}, ${quoteIdent(spec.idColumn)}` : quoteIdent(spec.idColumn);
  const limit = Math.max(1, Math.min(5000, Math.floor(opts.limit)));
  const offset = Math.max(0, Math.floor(opts.offset));
  return { sql: `SELECT * FROM ${base}${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params };
}

export function countQuery(spec: TableSpec): string {
  return `SELECT COUNT(*) AS n FROM ${baseOf(spec)}`;
}

export function validateTables(tables: unknown): string | null {
  if (!Array.isArray(tables) || !tables.length) return "حدد جدولاً واحداً على الأقل.";
  const names = new Set<string>();
  for (const t of tables as TableSpec[]) {
    if (!t || typeof t !== "object") return "تعريف جدول غير صالح.";
    if (typeof t.name !== "string" || !t.name.trim()) return "لكل جدول اسم.";
    if (names.has(t.name)) return `الجدول «${t.name}» مكرر.`;
    names.add(t.name);
    if (typeof t.idColumn !== "string" || !t.idColumn.trim()) return `حدد عمود المعرّف للجدول «${t.name}».`;
    if (t.updatedColumn !== undefined && (typeof t.updatedColumn !== "string" || !t.updatedColumn.trim())) return `عمود التحديث للجدول «${t.name}» غير صالح.`;
    if (t.query !== undefined) {
      if (typeof t.query !== "string") return `استعلام الجدول «${t.name}» غير صالح.`;
      try {
        assertSelectOnly(t.query);
      } catch (e) {
        return `${t.name}: ${(e as Error).message}`;
      }
    }
  }
  return null;
}
