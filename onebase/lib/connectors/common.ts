// Helpers shared by connectors: stable hashing, dot paths, value coercion.

/** JSON with sorted keys, so the same row always hashes the same. */
export function stableStringify(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(typeof v === "bigint" ? String(v) : v) ?? "null";
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (ArrayBuffer.isView(v)) return JSON.stringify(`bytes:${(v as Uint8Array).byteLength}`);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

export function hashString(s: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(s);
  return h.digest("hex").slice(0, 32);
}

export function hashBytes(b: Uint8Array): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(b);
  return h.digest("hex").slice(0, 32);
}

export function rowHash(fields: Record<string, unknown>): string {
  return hashString(stableStringify(fields));
}

/** `a.b.0.c` on an object; "" returns the value itself. */
export function getPath(obj: unknown, path: string | undefined): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Values stored in records: JSON-safe (dates as ISO strings, bigint as string, bytes dropped). */
export function plainValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (v instanceof Date) return v.toISOString();
  if (ArrayBuffer.isView(v)) return null;
  if (Array.isArray(v)) return v.map(plainValue);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, plainValue(x)]));
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  return v;
}

/** Field names onebase can store: no leading "$" or "_", no empty names. */
export function safeKey(k: string): string {
  let s = k.trim() || "field";
  if (s.startsWith("$") || s.startsWith("_")) s = `f${s}`;
  return s;
}

export function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[safeKey(k)] = plainValue(v);
  return out;
}

export function idString(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "object") return null;
  return String(v);
}

/** Cursor compare: numbers numerically, everything else as strings. */
export function maxCursor(a: string | null, b: unknown): string | null {
  if (b === null || b === undefined || b === "") return a;
  const sb = b instanceof Date ? b.toISOString() : String(b);
  if (a === null) return sb;
  const na = Number(a);
  const nb = Number(sb);
  if (Number.isFinite(na) && Number.isFinite(nb) && a.trim() !== "" && sb.trim() !== "") return nb > na ? sb : a;
  return sb > a ? sb : a;
}

export const ROW_BATCH = 200;
