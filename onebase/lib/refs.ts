// [R#] citations: which reference numbers an answer uses, and an honest report of the
// ones that point at nothing (AGENT_LAYER: dangling citations are dropped, never kept).

export const REF_RE = /\[R(\d{1,3})\]/g;

export function refNum(n: number): string {
  return `[R${n}]`;
}

/** Distinct reference numbers in order of first appearance. */
export function usedRefNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(REF_RE)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Reference numbers in the text that no result can back (<= 0 or beyond `available`). */
export function danglingRefs(text: string, available: number): number[] {
  return usedRefNumbers(text).filter((n) => n > available);
}

/** Replace every citation with nothing (used for word counts and plain-text exports). */
export function stripRefs(text: string): string {
  return text.replace(REF_RE, "").replace(/[ \t]{2,}/g, " ").replace(/ ?\n ?\n/g, "\n\n");
}

/** Arabic page label used by citations and report sources. */
export function pageLabel(page: number | null): string | null {
  return page === null || page === undefined ? null : `ص ${page}`;
}
