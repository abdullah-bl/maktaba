// Pure retrieval maths for search: reciprocal-rank fusion, rerank scoring, document
// grouping, snippets and highlight ranges. Nothing here touches ctx, so tests call it directly.
import { normalize } from "./arabic";

export const RRF_K = 60;
/** Candidates taken from every list (FTS and each embedding model) before fusion. */
export const CANDIDATES_PER_LIST = 60;
/** Fused candidates handed to the reranker. */
export const RERANK_TOP = 30;
export const DEFAULT_LIMIT = 20;

export type Ranked = { key: string; score: number };
export type Fused = { key: string; rrf: number; inLists: number; best: number };

/**
 * Reciprocal-rank fusion over any number of ranked lists (CONTRACT §3 search: k = 60).
 * A key found by more lists and nearer the top of each list ranks first; ties break on
 * the best raw score seen, then on the key so the order is deterministic.
 */
export function reciprocalRankFusion(lists: Ranked[][], k = RRF_K): Fused[] {
  const acc = new Map<string, Fused>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      if (!item || seen.has(item.key)) continue;
      seen.add(item.key);
      const cur = acc.get(item.key) ?? { key: item.key, rrf: 0, inLists: 0, best: -Infinity };
      cur.rrf += 1 / (k + rank + 1);
      cur.inLists += 1;
      if (item.score > cur.best) cur.best = item.score;
      acc.set(item.key, cur);
    }
  }
  return [...acc.values()].sort(
    (a, b) => b.rrf - a.rrf || b.inLists - a.inLists || b.best - a.best || (a.key < b.key ? -1 : 1),
  );
}

/** Map raw scores onto [0, 1] by min-max; a constant or empty input maps to 0.5 / []. */
export function minMax(values: number[]): number[] {
  if (values.length === 0) return [];
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi === lo) return values.map(() => 0.5);
  return values.map((v) => (v - lo) / (hi - lo));
}

/** Final 0..1 score of a reranked list (window first, by rerank score; the rest by fusion). */
export function finalScores(fused: Fused[], reranked: Ranked[] | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!reranked) {
    const top = fused[0]?.rrf ?? 1;
    for (const f of fused) out.set(f.key, top > 0 ? Math.max(0.01, f.rrf / top) : 0);
    return out;
  }
  const mm = minMax(reranked.map((r) => r.score));
  reranked.forEach((r, i) => out.set(r.key, 0.3 + 0.7 * (mm[i] ?? 0)));
  const windowKeys = new Set(reranked.map((r) => r.key));
  const rest = fused.filter((f) => !windowKeys.has(f.key));
  const top = rest[0]?.rrf ?? 0;
  for (const f of rest) out.set(f.key, top > 0 ? 0.3 * (f.rrf / top) : 0);
  return out;
}

/** Position-preserving view of `text` after normalisation: `map[i]` is the index in `text` of norm[i]. */
export function normMap(text: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  let i = 0;
  for (const raw of text) {
    const n = normalize(raw);
    for (let j = 0; j < n.length; j++) {
      if (n.charCodeAt(j) === 32) continue;
      norm += n[j];
      map.push(i);
    }
    i += raw.length;
  }
  return { norm, map };
}

/** Character ranges of every form inside [a, b) of the text, merged, in snippet-local coordinates. */
function rangesInside(text: string, hits: Hit[], a: number, b: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const h of hits) {
    const s = h.oStart;
    const e = h.oEnd;
    if (s < a || e > b) continue;
    out.push([s - a, e - a]);
  }
  out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: Array<[number, number]> = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

type Hit = { form: number; oStart: number; oEnd: number };

export type Snippet = { snippet: string; highlights: Array<[number, number]> };

/**
 * Snippet around the densest cluster of query forms, with char ranges of the forms inside it.
 * `forms` are normalised query terms (WORKER_API §4 normalisation); matching is done on a
 * normalised copy of the text that keeps a char-for-char map back to the original.
 */
export function buildSnippet(text: string, forms: string[], radius = 110): Snippet {
  if (!text) return { snippet: "", highlights: [] };
  const { norm, map } = normMap(text);
  const hits: Hit[] = [];
  for (let f = 0; f < forms.length; f++) {
    const form = forms[f];
    if (!form) continue;
    let i = norm.indexOf(form);
    let guard = 0;
    while (i !== -1 && guard++ < 400) {
      const oStart = map[i] ?? 0;
      const oEnd = (map[i + form.length - 1] ?? oStart) + 1;
      hits.push({ form: f, oStart, oEnd });
      i = norm.indexOf(form, i + 1);
    }
  }
  if (hits.length === 0) {
    return { snippet: text.length > radius * 2 ? text.slice(0, radius * 2) : text, highlights: [] };
  }
  let best = hits[0]!;
  let bestN = -1;
  for (const h of hits) {
    let n = 0;
    const seen = new Set<number>();
    for (const o of hits) {
      if (o.oStart < h.oStart + radius && o.oEnd > h.oStart - radius && !seen.has(o.form)) {
        seen.add(o.form);
        n++;
      }
    }
    if (n > bestN) {
      bestN = n;
      best = h;
    }
  }
  let a = Math.max(0, best.oStart - radius);
  let b = Math.min(text.length, best.oEnd + radius);
  if (a > 0) {
    // start on a word boundary so the first word is whole
    while (a < best.oStart && !/\s/.test(text[a - 1]!)) a++;
  }
  if (b < text.length) {
    while (b > best.oEnd && !/\s/.test(text[b]!)) b--;
  }
  return { snippet: text.slice(a, b), highlights: rangesInside(text, hits, a, b) };
}

/** Group ordered hits by document, keeping order and the best score per document. */
export function groupByDoc<T extends { docId: string; score: number }>(hits: T[]): Array<{ docId: string; hits: T[]; bestScore: number }> {
  const order: string[] = [];
  const byDoc = new Map<string, T[]>();
  for (const h of hits) {
    let arr = byDoc.get(h.docId);
    if (!arr) {
      arr = [];
      byDoc.set(h.docId, arr);
      order.push(h.docId);
    }
    arr.push(h);
  }
  return order.map((docId) => {
    const dh = byDoc.get(docId)!;
    return { docId, hits: dh, bestScore: Math.max(...dh.map((h) => h.score)) };
  });
}
