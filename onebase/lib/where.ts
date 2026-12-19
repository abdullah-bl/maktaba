// `Where` filters on record fields (CONTRACT §3 datasets:records). Pure, unit-tested.
import { normalize } from "./arabic";

export type Op = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "in";
export type Cond = { op: Op; value: unknown };
export type Where = Record<string, unknown>;
const OPS = new Set<Op>(["eq", "ne", "gt", "gte", "lt", "lte", "contains", "in"]);
const TOP = new Set(["status", "title", "date", "externalId"]);

export function condOf(x: unknown): Cond {
  if (x && typeof x === "object" && !Array.isArray(x) && "op" in x && OPS.has((x as Cond).op)) return { op: (x as Cond).op, value: (x as Cond).value };
  return { op: "eq", value: x };
}

function num(x: unknown): number | null {
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  if (typeof x === "string" && x.trim() !== "") {
    const n = Number(x);
    if (Number.isFinite(n)) return n;
    if (/^\d{4}-\d{2}-\d{2}/.test(x)) {
      const t = Date.parse(x);
      return Number.isNaN(t) ? null : t;
    }
  }
  if (typeof x === "boolean") return x ? 1 : 0;
  return null;
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  const na = num(a);
  const nb = num(b);
  if (na !== null && nb !== null && typeof a !== "boolean" && typeof b !== "boolean") return na === nb;
  return normalize(String(a)) === normalize(String(b));
}

export function test(value: unknown, c: Cond): boolean {
  switch (c.op) {
    case "eq":
      return same(value, c.value);
    case "ne":
      return !same(value, c.value);
    case "in":
      return Array.isArray(c.value) && c.value.some((x) => same(value, x));
    case "contains": {
      if (value === null || value === undefined) return false;
      if (Array.isArray(value)) return value.some((x) => same(x, c.value));
      return normalize(typeof value === "object" ? JSON.stringify(value) : String(value)).includes(normalize(String(c.value)));
    }
    default: {
      const a = num(value);
      const b = num(c.value);
      let cmp: number;
      if (a !== null && b !== null) cmp = a - b;
      else if (value === null || value === undefined) return false;
      else cmp = String(value).localeCompare(String(c.value), "ar", { numeric: true });
      return c.op === "gt" ? cmp > 0 : c.op === "gte" ? cmp >= 0 : c.op === "lt" ? cmp < 0 : cmp <= 0;
    }
  }
}

export function applyWhere<T extends { fields: Record<string, unknown> }>(rows: T[], where: Where | null | undefined): T[] {
  const entries = Object.entries(where ?? {}).map(([k, x]) => [k, condOf(x)] as const);
  if (!entries.length) return rows;
  return rows.filter((r) => entries.every(([k, c]) => test(TOP.has(k) && !(k in r.fields) ? (r as unknown as Record<string, unknown>)[k] : r.fields[k], c)));
}
