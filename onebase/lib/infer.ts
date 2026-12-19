// Schema inference, mapping, text projection and chunking for table records (CONTRACT §1 datasets,
// §2 pipeline). Pure functions: the sync engine and tests call them directly.
import { normalize } from "./arabic";
import type { Field, FieldRole, FieldType, Mapping } from "./types";

export const SAMPLE_ROWS = 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const TITLE_NAMES = /^(title|name|full_?name|subject|label|heading|display_?name|اسم|الاسم|عنوان|العنوان)$/i;
const DATE_NAMES = /(date|time|_at$|^at$|updated|created|modified|تاريخ)/i;

export const DOCUMENT_SCHEMA: Field[] = [
  { name: "title", type: "string", nullable: false, distinctCount: null, samples: [], role: "title" },
  { name: "filename", type: "string", nullable: true, distinctCount: null, samples: [], role: null },
  { name: "mimeType", type: "string", nullable: true, distinctCount: null, samples: [], role: "category" },
  { name: "pageCount", type: "number", nullable: true, distinctCount: null, samples: [], role: null },
  { name: "language", type: "string", nullable: true, distinctCount: null, samples: [], role: "category" },
  { name: "url", type: "string", nullable: true, distinctCount: null, samples: [], role: null },
  { name: "path", type: "string", nullable: true, distinctCount: null, samples: [], role: null },
];
export const DOCUMENT_MAPPING: Mapping = { idField: null, titleField: "title", textFields: [], dateField: null };

function typeOfValue(v: unknown): FieldType | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "object") return "json";
  const s = String(v);
  if (DATE_RE.test(s) && !Number.isNaN(Date.parse(s))) return "date";
  return "string";
}

const sampleOf = (v: unknown) => (typeof v === "object" ? JSON.stringify(v) : String(v)).slice(0, 120);

/** Infer field types, distinct counts, samples and roles from rows. */
export function inferFields(rows: Record<string, unknown>[], opts: { idField?: string | null } = {}): Field[] {
  const rs = rows.slice(0, SAMPLE_ROWS);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const r of rs) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); names.push(k); }
  const fields: Field[] = names.map((name) => {
    const types = new Map<FieldType, number>();
    const distinct = new Set<string>();
    const samples: string[] = [];
    let nulls = 0;
    let totalLen = 0;
    let totalWords = 0;
    let strings = 0;
    for (const r of rs) {
      const v = r[name];
      const t = typeOfValue(v);
      if (!t) { nulls++; continue; }
      types.set(t, (types.get(t) ?? 0) + 1);
      const s = sampleOf(v);
      distinct.add(s);
      if (samples.length < 5 && !samples.includes(s)) samples.push(s);
      if (t === "string") {
        const str = String(v);
        strings++;
        totalLen += str.length;
        totalWords += str.trim().split(/\s+/).length;
      }
    }
    let type: FieldType = "string";
    const nonNull = rs.length - nulls;
    if (nonNull) {
      if (types.size === 1) type = [...types.keys()][0]!;
      else type = (types.get("json") ?? 0) > nonNull / 2 ? "json" : "string";
    }
    if (type === "string" && strings && (totalLen / strings >= 60 || totalWords / strings >= 8)) type = "text";
    return { name, type, nullable: nulls > 0, distinctCount: distinct.size, samples, role: null as FieldRole };
  });
  assignRoles(fields, rs.length, opts.idField ?? null);
  return fields;
}

function assignRoles(fields: Field[], n: number, idField: string | null): void {
  const id = (idField && fields.find((f) => f.name === idField)) || fields.find((f) => /^(id|_id|fid|uuid|key)$/i.test(f.name) && f.distinctCount === n);
  if (id) id.role = "id";
  const titleCandidates = fields.filter((f) => f.role === null && f.type === "string");
  const title = titleCandidates.find((f) => TITLE_NAMES.test(f.name)) ?? titleCandidates.find((f) => n > 0 && (f.distinctCount ?? 0) / n >= 0.8 && !/(_id|id)$/i.test(f.name) && !/(email|phone|url|link|هاتف|بريد)/i.test(f.name));
  if (title) title.role = "title";
  for (const f of fields) {
    if (f.role) continue;
    if (f.type === "text") f.role = "text";
    else if (f.type === "date" && DATE_NAMES.test(f.name)) f.role = "date";
    else if (f.type === "string" && n >= 5 && (f.distinctCount ?? 0) >= 1 && (f.distinctCount ?? 0) <= Math.max(2, Math.min(50, n * 0.5)) && !/(_id|id)$/i.test(f.name)) f.role = "category";
  }
  // only one date role: the most "date-like" name wins
  const dates = fields.filter((f) => f.role === "date");
  if (dates.length > 1) {
    const best = dates.find((f) => /^(date|تاريخ)/i.test(f.name)) ?? dates.find((f) => /created/i.test(f.name)) ?? dates[0]!;
    for (const f of dates) if (f !== best) f.role = null;
  }
}

/** Merge a fresh inference with the stored schema: user role edits win. */
export function mergeSchema(fresh: Field[], overrides: Record<string, FieldRole> | undefined): Field[] {
  if (!overrides) return fresh;
  return fresh.map((f) => (Object.hasOwn(overrides, f.name) ? { ...f, role: overrides[f.name] ?? null } : f));
}

export function mappingFromSchema(fields: Field[]): Mapping {
  return {
    idField: fields.find((f) => f.role === "id")?.name ?? null,
    titleField: fields.find((f) => f.role === "title")?.name ?? null,
    textFields: fields.filter((f) => f.role === "text").map((f) => f.name),
    dateField: fields.find((f) => f.role === "date")?.name ?? null,
  };
}

const str = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

export function titleOf(fields: Record<string, unknown>, mapping: Mapping, fallback: string): string {
  const t = mapping.titleField ? str(fields[mapping.titleField]).trim() : "";
  return (t || fallback).slice(0, 300);
}

export function dateOf(fields: Record<string, unknown>, mapping: Mapping): number | null {
  if (!mapping.dateField) return null;
  const v = fields[mapping.dateField];
  if (typeof v === "number") return v > 1e11 ? v : v * 1000;
  const t = Date.parse(str(v));
  return Number.isNaN(t) ? null : t;
}

export const MAX_TEXT = 200_000;

/**
 * Search text for a table record: the title, the text fields in full, then every other short
 * scalar field as "name: value" so exact values (cities, codes) are findable too.
 */
export function projectText(fields: Record<string, unknown>, mapping: Mapping, schema: Field[]): string {
  const parts: string[] = [];
  const title = mapping.titleField ? str(fields[mapping.titleField]).trim() : "";
  if (title) parts.push(title);
  for (const f of mapping.textFields) {
    const t = str(fields[f]).trim();
    if (t) parts.push(t);
  }
  const used = new Set([mapping.titleField, ...mapping.textFields]);
  const types = new Map(schema.map((f) => [f.name, f.type]));
  const facts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (used.has(k) || v === null || v === undefined || v === "") continue;
    if (types.get(k) === "json" || typeof v === "object") continue;
    const s = str(v);
    if (s.length > 200) continue;
    facts.push(`${k}: ${s}`);
  }
  if (facts.length) parts.push(facts.join(" · "));
  return parts.join("\n\n").slice(0, MAX_TEXT);
}

export type TextChunk = { ordinal: number; text: string; page: number | null; sectionPath: string | null; kind: string; tokens: number };

/** Paragraph/sentence chunks of 450–900 characters (hard max 1,200), as the worker does. */
export function chunkText(text: string, maxChars = 900): TextChunk[] {
  const out: TextChunk[] = [];
  const paras = text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
  let cur = "";
  const push = (t: string) => {
    const s = t.trim();
    if (s) out.push({ ordinal: out.length, text: s, page: null, sectionPath: null, kind: "text", tokens: Math.ceil(s.length / 4) });
  };
  for (const p of paras) {
    if (cur && cur.length + p.length + 1 > maxChars) { push(cur); cur = ""; }
    if (p.length <= 1200 - (cur ? cur.length + 1 : 0)) { cur = cur ? `${cur}\n${p}` : p; continue; }
    // a long paragraph: cut on sentence ends
    let rest = p;
    while (rest.length > 1200) {
      let cut = -1;
      for (const sep of [". ", "، ", "؛ ", "? ", "؟ ", "! ", " "]) {
        const i = rest.lastIndexOf(sep, maxChars);
        if (i >= 300) { cut = i + sep.length; break; }
      }
      if (cut < 0) cut = maxChars;
      push(cur ? `${cur}\n${rest.slice(0, cut)}` : rest.slice(0, cut));
      cur = "";
      rest = rest.slice(cut);
    }
    cur = rest;
  }
  push(cur);
  return out;
}

export function snippetOf(text: string, n = 240): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export { normalize };
