/* Arabic labels and number/date formatting (UI_SPEC §5). Western digits throughout. */
import type { FieldRole, FieldType, LinkKind, RecordStatus, RunStatus, SourceKind, SourceStatus } from "./types";

const nf = new Intl.NumberFormat("ar-SA-u-nu-latn");
export const num = (n: number | null | undefined) => (n === null || n === undefined ? "—" : nf.format(n));
const pf = new Intl.NumberFormat("ar-SA-u-nu-latn", { style: "percent", maximumFractionDigits: 0 });
export const pct = (n: number) => pf.format(n);

export const SOURCE_KIND: Record<SourceKind, string> = {
  folder: "مجلد",
  upload: "رفع يدوي",
  url: "روابط ويب",
  rest_api: "REST API",
  sqlite: "SQLite",
  postgres: "PostgreSQL",
};
export const SOURCE_KIND_NOTE: Record<SourceKind, string> = {
  folder: "مجلد على هذا الجهاز. تُقرأ ملفاته وتُحلَّل وتُراقَب تغييراته.",
  upload: "ملفات وملاحظات تضيفها من الواجهة، أو يضيفها وكيل عبر MCP.",
  url: "صفحات أو ملفات على الويب تُجلب وتُحدَّث على جدول.",
  rest_api: "واجهة JSON: تُقرأ عناصرها صفحةً بعد صفحة، ويُحدَّث الجديد منها فقط إن أمكن.",
  sqlite: "ملف قاعدة بيانات SQLite، يُفتح للقراءة فقط. كل جدول مجموعة بيانات.",
  postgres: "قاعدة PostgreSQL في معاملة قراءة فقط. رابط الاتصال يبقى في ملف الأسرار.",
};
export const SOURCE_ICON: Record<SourceKind, string> = {
  folder: "folder",
  upload: "upload",
  url: "link",
  rest_api: "api",
  sqlite: "db",
  postgres: "db",
};

export const SOURCE_STATUS: Record<SourceStatus, string> = { idle: "جاهز", syncing: "جارٍ المزامنة", error: "تعذّرت المزامنة" };
export const RUN_STATUS: Record<RunStatus, string> = { running: "جارٍ", ok: "تمت", error: "تعذّرت", cancelled: "أُلغيت" };
export const RUN_TRIGGER: Record<string, string> = { schedule: "مجدولة", manual: "يدوية", mcp: "من وكيل" };
export const RECORD_STATUS: Record<RecordStatus, string> = {
  pending: "في الانتظار",
  processing: "جارٍ المعالجة",
  ready: "جاهز",
  error: "تعذّر",
  skipped: "بلا تضمين",
};
export const FIELD_TYPE: Record<FieldType, string> = { string: "نص قصير", text: "نص طويل", number: "رقم", boolean: "منطقي", date: "تاريخ", json: "JSON" };
export const FIELD_ROLE: Record<Exclude<FieldRole, null>, string> = { id: "معرّف", title: "عنوان", text: "نص", date: "تاريخ", category: "فئة" };
export const LINK_KIND: Record<string, string> = { field: "تطابق حقول", entity: "كيانات مشتركة", semantic: "تشابه دلالي", manual: "يدوي" };
export const LINK_KINDS: LinkKind[] = ["field", "entity", "semantic"];

/** Arabic plural forms for counted nouns: [one, two, few (3–10), many (11+)]. */
export function count(n: number, forms: [string, string, string, string]): string {
  if (n === 0) return `${num(0)} ${forms[3]}`;
  if (n === 1) return forms[0];
  if (n === 2) return forms[1];
  const r = n % 100;
  if (r >= 3 && r <= 10) return `${num(n)} ${forms[2]}`;
  return `${num(n)} ${forms[3]}`;
}
export const recordsCount = (n: number) => count(n, ["سجل واحد", "سجلان", "سجلات", "سجلًا"]);
export const datasetsCount = (n: number) => count(n, ["مجموعة واحدة", "مجموعتان", "مجموعات", "مجموعة"]);
export const sourcesCount = (n: number) => count(n, ["مصدر واحد", "مصدران", "مصادر", "مصدرًا"]);
export const resultsCount = (n: number) => count(n, ["نتيجة واحدة", "نتيجتان", "نتائج", "نتيجة"]);
export const fieldsCount = (n: number) => count(n, ["حقل واحد", "حقلان", "حقول", "حقلًا"]);
export const linksCount = (n: number) => count(n, ["رابط واحد", "رابطان", "روابط", "رابطًا"]);
export const minutesCount = (n: number) => count(n, ["دقيقة واحدة", "دقيقتان", "دقائق", "دقيقة"]);
export const modelsCount = (n: number) => count(n, ["نموذج واحد", "نموذجان", "نماذج", "نموذجًا"]);

export function every(minutes: number): string {
  if (minutes % 1440 === 0) {
    const d = minutes / 1440;
    return d === 1 ? "كل يوم" : `كل ${count(d, ["يوم", "يومين", "أيام", "يومًا"])}`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? "كل ساعة" : h === 2 ? "كل ساعتين" : `كل ${count(h, ["ساعة", "ساعتين", "ساعات", "ساعة"])}`;
  }
  return minutes === 1 ? "كل دقيقة" : minutes === 2 ? "كل دقيقتين" : `كل ${minutesCount(minutes)}`;
}

const rtf = new Intl.RelativeTimeFormat("ar-SA-u-nu-latn", { numeric: "auto" });
export function ago(ts: number | null | undefined): string {
  if (!ts) return "—";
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
const dtf = new Intl.DateTimeFormat("ar-SA-u-nu-latn-ca-gregory", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
export const dateTime = (ts: number) => dtf.format(ts);
const tf = new Intl.DateTimeFormat("ar-SA-u-nu-latn", { hour: "numeric", minute: "2-digit", second: "2-digit" });
export const time = (ts: number) => tf.format(ts);

export function duration(msTotal: number): string {
  const s = Math.max(0, Math.round(msTotal / 1000));
  if (s < 60) return `${num(s)} ث`;
  const m = Math.floor(s / 60);
  return `${num(m)} د ${num(s % 60)} ث`;
}
export const ms = (n: number) => (n >= 1000 ? `${nf.format(Math.round(n / 100) / 10)} ث` : `${num(n)} ملّي`);

/** How fresh a source is: ok (synced within 2× its schedule), stale, or never synced. */
export function freshness(lastSyncAt: number | null, everyMinutes: number | null | undefined): "fresh" | "stale" | "never" {
  if (!lastSyncAt) return "never";
  const window = (everyMinutes ?? 24 * 60) * 2 * 60_000;
  return Date.now() - lastSyncAt <= window ? "fresh" : "stale";
}

/** A field value as short display text. */
export function cell(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "number") return num(v);
  if (typeof v === "boolean") return v ? "نعم" : "لا";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

export function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") return (e as { message: string }).message;
  return "حدث خطأ غير متوقع.";
}

/** "in 20 minutes", or "overdue" when the scheduled time has passed (e.g. the source is failing). */
export const nextRun = (ts: number) => (ts < Date.now() - 30_000 ? "متأخرة" : ago(ts));
export const chunksCount = (n: number) => count(n, ["مقطع واحد", "مقطعان", "مقاطع", "مقطعًا"]);
export const pagesCount = (n: number) => count(n, ["صفحة واحدة", "صفحتان", "صفحات", "صفحة"]);

/** A field value on the record page: ISO timestamps read as dates, ids as written. */
export function valueText(key: string, v: unknown): string {
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return v.length > 10 ? dateTime(t) : date(t);
  }
  if (typeof v === "number" && /(^id$|_id$|_ref$|^code$)/i.test(key)) return String(v);
  return cell(v);
}
