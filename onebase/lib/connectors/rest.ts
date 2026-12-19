// REST API connector: GET/POST JSON, items at a dot path, five pagination styles, optional
// incremental reads (`incrementalParam=<max incrementalField seen>`).
import { getPath, idString, maxCursor, plainRow, rowHash } from "./common";
import { type Connector, ConnectorError, type ReadEvent, type Row } from "./types";

export type Pagination = { type: "none" | "page" | "offset" | "cursor" | "link_header"; param?: string; sizeParam?: string; size?: number; cursorPath?: string };
export type RestConfig = {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  itemsPath: string;
  idField: string;
  pagination: Pagination;
  maxPages?: number;
  incrementalField?: string;
  incrementalParam?: string;
};

export const DEFAULT_MAX_PAGES = 100;

/** Headers with the secret applied: `{{secret}}` in a value is replaced, else it becomes Authorization. */
export function buildHeaders(cfg: RestConfig, secret: string | null): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json", ...(cfg.headers ?? {}) };
  if (secret) {
    let used = false;
    for (const [k, v] of Object.entries(h)) {
      if (v.includes("{{secret}}")) {
        h[k] = v.split("{{secret}}").join(secret);
        used = true;
      }
    }
    if (!used) h.authorization = secret;
  }
  if (cfg.method === "POST") h["content-type"] ??= "application/json";
  return h;
}

/** `<url>; rel="next"` from a Link header. */
export function nextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?([^";]+)"?/i);
    if (m && m[2]!.split(/\s+/).includes("next")) return m[1]!;
  }
  return null;
}

export function restValidate(c: unknown): string | null {
  const cfg = c as RestConfig;
  if (!cfg || typeof cfg.url !== "string") return "حدد عنوان الواجهة (url).";
  try {
    const u = new URL(cfg.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "العنوان يجب أن يبدأ بـ http أو https.";
  } catch {
    return "عنوان الواجهة غير صالح.";
  }
  if (cfg.method !== "GET" && cfg.method !== "POST") return "الطريقة GET أو POST.";
  if (typeof cfg.itemsPath !== "string") return "حدد مسار العناصر (itemsPath، \"\" للجذر).";
  if (typeof cfg.idField !== "string" || !cfg.idField) return "حدد حقل المعرّف (idField).";
  const p = cfg.pagination;
  if (!p || !["none", "page", "offset", "cursor", "link_header"].includes(p.type)) return "نوع الترقيم غير معروف.";
  if (p.type === "cursor" && !p.cursorPath) return "الترقيم بالمؤشر يحتاج cursorPath.";
  if (p.size !== undefined && !(Number.isInteger(p.size) && p.size > 0)) return "حجم الصفحة عدد صحيح موجب.";
  if (cfg.maxPages !== undefined && !(Number.isInteger(cfg.maxPages) && cfg.maxPages > 0)) return "maxPages عدد صحيح موجب.";
  if (!!cfg.incrementalField !== !!cfg.incrementalParam) return "القراءة التزايدية تحتاج incrementalField و incrementalParam معاً.";
  if (cfg.headers && (typeof cfg.headers !== "object" || Object.values(cfg.headers).some((v) => typeof v !== "string"))) return "الترويسات نصوص فقط.";
  return null;
}

export const restConnector: Connector = {
  kind: "rest_api",
  secret: "optional",
  validate: restValidate,
  async *read(cfg: RestConfig, secret, opts): AsyncGenerator<ReadEvent> {
    const key = "items";
    const incremental = !!(cfg.incrementalField && cfg.incrementalParam);
    const startCursor = incremental ? (opts.cursors[key] ?? null) : null;
    let cursor = startCursor;
    yield { type: "dataset", dataset: { key, name: new URL(cfg.url).pathname.split("/").filter(Boolean).pop() || "items", kind: "table", full: !opts.limitPages && (!incremental || startCursor === null) } };
    const p = cfg.pagination;
    const headers = buildHeaders(cfg, secret);
    const maxPages = opts.limitPages ? 1 : (cfg.maxPages ?? DEFAULT_MAX_PAGES);
    let page = 1;
    let offset = 0;
    let pageCursor: string | null = null;
    let nextUrl: string | null = null;
    let exhausted = false;
    for (let n = 0; n < maxPages; n++) {
      if (opts.signal?.aborted) return;
      const u = new URL(nextUrl ?? cfg.url);
      if (!nextUrl) {
        if (p.type === "page") u.searchParams.set(p.param || "page", String(page));
        if (p.type === "offset") u.searchParams.set(p.param || "offset", String(offset));
        if (p.type === "cursor" && pageCursor) u.searchParams.set(p.param || "cursor", pageCursor);
        if (p.sizeParam && p.size && p.type !== "none") u.searchParams.set(p.sizeParam, String(p.size));
        if (incremental && startCursor !== null) u.searchParams.set(cfg.incrementalParam!, startCursor);
      }
      let res: Response;
      try {
        res = await fetch(u, {
          method: cfg.method,
          headers,
          body: cfg.method === "POST" ? JSON.stringify(cfg.body ?? {}) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e) {
        throw new ConnectorError(`تعذّر الاتصال بـ ${u.origin}${u.pathname}: ${(e as Error).message}`);
      }
      if (!res.ok) throw new ConnectorError(`ردّت الواجهة بـ HTTP ${res.status} (${u.pathname})`);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new ConnectorError("الرد ليس JSON.");
      }
      const items = getPath(body, cfg.itemsPath);
      if (!Array.isArray(items)) throw new ConnectorError(`لا توجد قائمة عند المسار «${cfg.itemsPath || "(الجذر)"}» في الرد.`);
      const rows: Row[] = [];
      let failed = 0;
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) { failed++; continue; }
        const id = idString(getPath(item, cfg.idField));
        if (id === null) { failed++; continue; }
        const fields = plainRow(item as Record<string, unknown>);
        rows.push({ externalId: id, contentHash: rowHash(fields), fields });
        if (incremental) cursor = maxCursor(cursor, getPath(item, cfg.incrementalField));
      }
      if (failed) yield { type: "failed", key, count: failed, line: `${failed} عنصراً بلا ${cfg.idField}` };
      if (rows.length) yield { type: "rows", key, rows };
      // next page
      if (p.type === "none" || !items.length) { exhausted = true; break; }
      if (p.type === "page") {
        if (p.size && items.length < p.size) { exhausted = true; break; }
        page++;
      } else if (p.type === "offset") {
        if (p.size && items.length < p.size) { exhausted = true; break; }
        offset += items.length;
      } else if (p.type === "cursor") {
        const c = idString(getPath(body, p.cursorPath));
        if (!c || c === pageCursor) { exhausted = true; break; }
        pageCursor = c;
      } else if (p.type === "link_header") {
        const next = nextLink(res.headers.get("link"));
        if (!next) { exhausted = true; break; }
        nextUrl = new URL(next, u).toString();
      }
    }
    if (!exhausted && !opts.limitPages) yield { type: "partial", key, line: `توقفت القراءة عند الحد الأعلى للصفحات (${maxPages}): لن تُعدّ الصفوف غير المقروءة محذوفة.` };
    if (incremental) yield { type: "cursor", key, cursor };
  },
};
