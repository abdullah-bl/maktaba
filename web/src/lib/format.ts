/* Arabic labels and number/date formatting (UI_SPEC §5). Western digits throughout. */
import type { DocStatus } from "./types";

const nf = new Intl.NumberFormat("ar-SA-u-nu-latn");
export const num = (n: number | null | undefined) => (n === null || n === undefined ? "—" : nf.format(n));

export const KIND_LABEL: Record<string, string> = {
  pdf: "PDF", docx: "Word", pptx: "PowerPoint", xlsx: "Excel", html: "صفحة ويب", md: "Markdown", txt: "نص", image: "صورة",
};
export const kindLabel = (k: string) => KIND_LABEL[k] ?? k.toUpperCase();

export const STATUS_LABEL: Record<DocStatus, string> = {
  queued: "في الانتظار", parsing: "جارٍ التحليل", chunking: "جارٍ التقسيم", embedding: "جارٍ التضمين", ready: "جاهز", error: "تعذّر",
};
export const isProcessing = (s: DocStatus) => s !== "ready" && s !== "error";

export const LINK_KIND: Record<string, string> = { semantic: "تشابه", cite: "اقتباس", entity: "شخصية أو جهة", manual: "يدوي" };

/** Arabic plural forms for counted nouns: [one, two, few (3–10), many (11+)]. */
export function count(n: number, forms: [string, string, string, string]): string {
  if (n === 1) return forms[0];
  if (n === 2) return forms[1];
  const r = n % 100;
  if (r >= 3 && r <= 10) return `${num(n)} ${forms[2]}`;
  return `${num(n)} ${forms[3]}`;
}
export const docsCount = (n: number) => count(n, ["مستند واحد", "مستندان", "مستندات", "مستندًا"]);
export const resultsCount = (n: number) => count(n, ["نتيجة واحدة", "نتيجتان", "نتائج", "نتيجة"]);
export const pagesCount = (n: number) => count(n, ["صفحة واحدة", "صفحتان", "صفحات", "صفحة"]);
export const linksCount = (n: number) => count(n, ["وصلة واحدة", "وصلتان", "وصلات", "وصلة"]);
export const wordsCount = (n: number) => count(n, ["كلمة واحدة", "كلمتان", "كلمات", "كلمة"]);
export const sourcesCount = (n: number) => count(n, ["مصدر واحد", "مصدران", "مصادر", "مصدرًا"]);
export const modelsCount = (n: number) => count(n, ["نموذج واحد", "نموذجان", "نماذج", "نموذجًا"]);
export const docsIn = (n: number) => (n === 1 ? "في مستند واحد" : n === 2 ? "في مستندين" : `في ${docsCount(n)}`);

const rtf = new Intl.RelativeTimeFormat("ar-SA-u-nu-latn", { numeric: "auto" });
export function ago(ts: number): string {
  const s = Math.round((ts - Date.now()) / 1000);
  const a = Math.abs(s);
  if (a < 45) return "الآن";
  if (a < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (a < 86400) return rtf.format(Math.round(s / 3600), "hour");
  if (a < 7 * 86400) return rtf.format(Math.round(s / 86400), "day");
  return date(ts);
}
const df = new Intl.DateTimeFormat("ar-SA-u-nu-latn-ca-gregory", { day: "numeric", month: "long", year: "numeric" });
export const date = (ts: number) => df.format(ts);
const tf = new Intl.DateTimeFormat("ar-SA-u-nu-latn", { hour: "numeric", minute: "2-digit" });
export const time = (ts: number) => tf.format(ts);

export function dayGroup(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = (today.getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000;
  if (diff <= 0) return "اليوم";
  if (diff === 1) return "أمس";
  if (diff < 7) return "هذا الأسبوع";
  return "أقدم";
}

export function bytes(n: number | null | undefined): string {
  if (!n) return "—";
  if (n < 1024) return `${num(n)} بايت`;
  if (n < 1024 * 1024) return `${num(Math.round(n / 1024))} ك.ب`;
  return `${nf.format(Math.round((n / 1024 / 1024) * 10) / 10)} م.ب`;
}

export const ms = (n: number) => (n >= 1000 ? `${nf.format(Math.round(n / 100) / 10)} ث` : `${num(n)} ملّي`);

export function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") return (e as { message: string }).message;
  return "حدث خطأ غير متوقع.";
}
