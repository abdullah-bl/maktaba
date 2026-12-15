/* Light Arabic normalisation for matching query words inside rendered text
 * (same letter rules as onebase/lib/arabic.ts normalize(), word-level only). */
const DIACRITICS = /[ً-ْٰـ]/g;

export function normalizeForMatch(word: string): string {
  return word
    .normalize("NFKC")
    .replace(DIACRITICS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/^(وال|بال|فال|كال|لل|ال)(?=.{3,})/, "")
    .toLowerCase();
}
