/* Markdown → safe HTML for answers and reports. `[R3]` becomes a citation pill the
 * components wire up with a delegated click/hover handler (data-ref). */
import DOMPurify from "dompurify";
import { marked } from "marked";

marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdown(md: string): string {
  const html = marked.parse(md, { async: false }) as string;
  const withRefs = html.replace(/\[(R\d+)\]/g, (_m, r: string) => `<button type="button" class="cite" data-ref="${r}">${r}</button>`);
  return DOMPurify.sanitize(withRefs, { ADD_ATTR: ["data-ref"] });
}

/** Headings of a markdown document, for a table of contents (## and ###). */
export function headingsOf(md: string): { level: number; text: string; id: string }[] {
  return [...md.matchAll(/^(#{2,3})\s+(.+)$/gm)].map((m, i) => ({ level: m[1]!.length, text: m[2]!.trim(), id: `h-${i}` }));
}

/** Give rendered h2/h3 the ids headingsOf() promised. */
export function withHeadingIds(html: string): string {
  let i = 0;
  return html.replace(/<h([23])>/g, (_m, l: string) => `<h${l} id="h-${i++}">`);
}
