// Arabic text normalisation + lexical query expansion.
// Mirrors docs/WORKER_API.md §4 step for step so the query the app builds is
// normalised exactly like the chunks the worker embeds.

const DIGITS: Record<string, string> = {};
for (let i = 0; i <= 9; i++) {
  DIGITS[String.fromCharCode(0x0660 + i)] = String(i); // Arabic-Indic
  DIGITS[String.fromCharCode(0x06f0 + i)] = String(i); // Extended Arabic-Indic
}

/** Characters removed outright (after NFKC): tashkeel, tatweel, zero-width and bidi marks. */
const STRIP = /[\u064B-\u0652\u0670\u06D6-\u06ED\u0640\u200B-\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
const LETTERS: Array<[RegExp, string]> = [
  [/[\u0623\u0625\u0622\u0671]/g, "\u0627"], // أ إ آ ٱ -> ا
  [/\u0624/g, "\u0648"], // ؤ -> و
  [/\u0626/g, "\u064A"], // ئ -> ي
  [/\u0629/g, "\u0647"], // ة -> ه
  [/\u0649/g, "\u064A"], // ى -> ي
  [/\u06A9/g, "\u0643"], // ک -> ك
];
const NOT_ALNUM = /[^\p{L}\p{N}]/gu;
const ARABIC = /[\u0600-\u06FF]/;

/**
 * Clitic prefixes, longest first so وال beats ال beats و. At most one prefix is stripped.
 * Article forms (ال and its combinations) need >= 3 letters left; a bare one-letter clitic
 * needs >= 4, because many 3-letter roots start with و ف ك ب ل (كتاب must not become تاب).
 * Keep identical to worker/src/maktaba_worker/text.py.
 */
const CLITICS: Array<[string, number]> = [
  ["وال", 3], ["بال", 3], ["فال", 3], ["كال", 3], ["لل", 3], ["ال", 3],
  ["و", 4], ["ف", 4], ["ك", 4], ["ب", 4], ["ل", 4],
];

export function normalize(text: string): string {
  let s = text.normalize("NFKC");
  s = s.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => DIGITS[d] ?? d);
  s = s.replace(STRIP, "");
  for (const [re, to] of LETTERS) s = s.replace(re, to);
  s = s.toLowerCase();
  // A dropped separator becomes a space, never a merger of the two words around it.
  s = s.replace(NOT_ALNUM, " ");
  return s.replace(/\s+/g, " ").trim();
}

/** True when the text contains at least one Arabic letter. */
export function hasArabic(text: string): boolean {
  return ARABIC.test(text);
}

/** Share of the minor script (among Arabic + Latin letters) that makes a text "mixed". */
const MIXED_SHARE = 0.1;

/**
 * Deterministic language guess, same thresholds as the worker's language_of():
 * Arabic share of Arabic+Latin letters >= 0.9 → "ar", <= 0.1 → "en", else "mixed".
 * No Arabic or Latin letters at all → "ar" (the library's default language).
 */
export function detectLanguage(text: string): "ar" | "en" | "mixed" {
  const ar = (text.match(/\p{Script=Arabic}/gu) ?? []).filter((c) => /\p{L}/u.test(c)).length;
  const la = (text.match(/\p{Script=Latin}/gu) ?? []).filter((c) => /\p{L}/u.test(c)).length;
  if (ar + la === 0) return "ar";
  const ratio = ar / (ar + la);
  if (ratio >= 1 - MIXED_SHARE) return "ar";
  if (ratio <= MIXED_SHARE) return "en";
  return "mixed";
}

export function titleKey(title: string): string {
  return normalize(title);
}

/** Clitic-stripped variant of an Arabic term, or null when no prefix applies. */
export function stripClitic(term: string): string | null {
  for (const [p, minRest] of CLITICS) {
    if (term.startsWith(p) && term.length - p.length >= minRest) return term.slice(p.length);
  }
  return null;
}

/**
 * Lexical query for FTS: normalised terms (>=3 chars) plus their clitic-stripped
 * variants, deduplicated, max 16 words (the FTS query limit).
 */
export function lexicalQuery(raw: string): { text: string; terms: string[] } {
  const norm = normalize(raw);
  const terms: string[] = [];
  for (const t of norm.split(" ")) {
    if (t.length < 3) continue;
    terms.push(t);
    const s = stripClitic(t);
    if (s) terms.push(s);
  }
  const unique = Array.from(new Set(terms)) as string[];
  return { text: unique.slice(0, 16).join(" "), terms: unique.slice(0, 16) };
}

/** Surface forms of the query terms, used for highlight ranges inside a snippet. */
export function surfaceForms(raw: string): string[] {
  return Array.from(new Set(raw.split(/\s+/).map((t) => normalize(t)).filter((t) => t.length >= 2)));
}

/** Token list used by the in-process lexical fallback (same rules as normalize()). */
export function tokens(text: string): string[] {
  return normalize(text).split(" ").filter(Boolean);
}

/**
 * In-process lexical score, used when the worker is down or the FTS query fails.
 * Not BM25: tf-saturating with a small weight for rarer (longer) terms.
 */
export function lexicalScore(queryTerms: string[], docTokens: string[], docLen: number): number {
  if (!queryTerms.length || !docTokens.length) return 0;
  const counts = new Map<string, number>();
  for (const t of docTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  let score = 0;
  for (const q of queryTerms) {
    const tf = counts.get(q);
    if (!tf) continue;
    const idf = 1 + Math.log(1 + q.length / 4);
    score += (tf / (tf + 1.2)) * idf;
  }
  return score / Math.sqrt(Math.max(1, docLen) / 60);
}

export function containsAll(needle: string[], haystack: string[]): boolean {
  return needle.every((n) => haystack.includes(n));
}
