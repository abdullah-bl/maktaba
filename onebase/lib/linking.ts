// Field-link detection by value overlap (pure, unit-tested in tests/linking.test.ts).
// A column `a` of dataset A links to column `b` of dataset B when most distinct values of `a`
// appear in `b` and `b` is a key of B (its id, or unique). orders.customer_id → customers.id.
import type { Id } from "../_generated/dataModel";
import type { FieldRole, FieldType } from "./types";

export type ColumnSet = {
  datasetId: Id<"datasets">;
  key: string;
  name: string;
  rows: number;
  fields: { name: string; role: FieldRole; type: FieldType }[];
  values: Record<string, string[]>;
};

export type LinkRow = {
  fromDatasetId: Id<"datasets">;
  toDatasetId: Id<"datasets">;
  kind: "field" | "entity" | "semantic";
  fromField: string | null;
  toField: string | null;
  score: number;
  count: number;
};

const singular = (s: string) => s.toLowerCase().replace(/(ies)$/, "y").replace(/(es|s)$/, "");

/** How strongly the FK column's name points at the target: "strong" names it, "weak" only looks like a reference. */
export function nameHint(fromField: string, to: { key: string; name: string }, toField: string): "strong" | "weak" | null {
  const f = fromField.toLowerCase();
  const targets = [to.key, to.name].map(singular).filter((t) => t.length >= 3);
  if (targets.some((t) => f.includes(t)) || (toField.toLowerCase() !== "id" && f === toField.toLowerCase())) return "strong";
  if (/(^|_|-)(id|key|code|ref|no|number)$/.test(f) || /[a-z]id$/.test(f)) return "weak";
  return null;
}

export function fieldLinks(from: ColumnSet, to: ColumnSet, opts: { minOverlap?: number; minMatches?: number } = {}): Omit<LinkRow, "kind">[] {
  const minOverlap = opts.minOverlap ?? 0.6;
  const minMatches = opts.minMatches ?? 3;
  const out: Omit<LinkRow, "kind">[] = [];
  const keys = to.fields.filter((f) => {
    const vals = to.values[f.name] ?? [];
    return vals.length >= minMatches && (f.role === "id" || (to.rows > 0 && vals.length === to.rows));
  });
  for (const a of from.fields) {
    if (a.role === "id" || a.role === "text" || a.role === "title") continue;
    const va = from.values[a.name] ?? [];
    if (va.length < minMatches) continue;
    let best: Omit<LinkRow, "kind"> | null = null;
    for (const b of keys) {
      if (a.type !== b.type && !(a.type === "string" || b.type === "string")) continue;
      const vb = new Set(to.values[b.name] ?? []);
      let matched = 0;
      for (const x of va) if (vb.has(x)) matched++;
      const overlap = matched / va.length;
      if (matched < minMatches || overlap < minOverlap) continue;
      // small integer columns (quantities, flags) overlap any id column: the name must point at
      // the target, or the overlap must be near total
      const hint = nameHint(a.name, to, b.name);
      const accept = (hint === "strong" && overlap >= minOverlap) || (hint === "weak" && overlap >= 0.9 && matched >= 5) || (matched >= 20 && overlap >= 0.95);
      if (!accept) continue;
      const score = Math.round(overlap * 1000) / 1000;
      if (!best || score > best.score || (score === best.score && matched > best.count)) {
        best = { fromDatasetId: from.datasetId, toDatasetId: to.datasetId, fromField: a.name, toField: b.name, score, count: matched };
      }
    }
    if (best) out.push(best);
  }
  return out;
}
