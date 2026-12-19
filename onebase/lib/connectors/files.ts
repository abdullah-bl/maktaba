// Folder, upload and URL connectors: each yields one `documents` dataset whose rows are files.
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { resolveHome } from "../env";
import { hashBytes } from "./common";
import { type Connector, ConnectorError, type ReadEvent, type Row } from "./types";

export const DEFAULT_EXTENSIONS = ["pdf", "docx", "pptx", "xlsx", "csv", "html", "htm", "md", "markdown", "txt", "png", "jpg", "jpeg", "tif", "tiff", "webp"];

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv", html: "text/html", htm: "text/html", md: "text/markdown", markdown: "text/markdown", txt: "text/plain",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", tif: "image/tiff", tiff: "image/tiff", webp: "image/webp",
};

export function mimeOf(filename: string, fallback = "application/octet-stream"): string {
  return MIME[extname(filename).slice(1).toLowerCase()] ?? fallback;
}

export function titleFromFilename(filename: string): string {
  return basename(filename).replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || filename;
}

/** The fixed fields of a `documents` dataset row (CONTRACT §1 datasets). */
export function documentFields(p: { title: string; filename: string | null; mimeType: string | null; url?: string | null; path?: string | null }): Record<string, unknown> {
  return { title: p.title, filename: p.filename, mimeType: p.mimeType, pageCount: null, language: null, url: p.url ?? null, path: p.path ?? null };
}

type FolderConfig = { path: string; recursive: boolean; extensions?: string[] };

async function listFiles(root: string, recursive: boolean, exts: Set<string>): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (dir === root) throw new ConnectorError(`تعذّرت قراءة المجلد ${root}: ${(e as Error).message}`);
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive) await walk(p);
      } else if (e.isFile() && exts.has(extname(e.name).slice(1).toLowerCase())) out.push(p);
    }
  };
  await walk(root);
  return out;
}

export function folderRoot(cfg: FolderConfig): string {
  return resolve(resolveHome(cfg.path));
}

export async function folderFileCount(cfg: FolderConfig): Promise<number> {
  return (await listFiles(folderRoot(cfg), cfg.recursive !== false, new Set((cfg.extensions?.length ? cfg.extensions : DEFAULT_EXTENSIONS).map((x) => x.toLowerCase().replace(/^\./, ""))))).length;
}

export const folderConnector: Connector = {
  kind: "folder",
  secret: "none",
  validate(c: unknown) {
    const cfg = c as FolderConfig;
    if (!cfg || typeof cfg.path !== "string" || !cfg.path.trim()) return "حدد مسار المجلد.";
    if (cfg.extensions !== undefined && (!Array.isArray(cfg.extensions) || cfg.extensions.some((x) => typeof x !== "string"))) return "قائمة الامتدادات غير صالحة.";
    return null;
  },
  async *read(cfg: FolderConfig, _secret, opts): AsyncGenerator<ReadEvent> {
    const root = folderRoot(cfg);
    const exts = new Set((cfg.extensions?.length ? cfg.extensions : DEFAULT_EXTENSIONS).map((x) => x.toLowerCase().replace(/^\./, "")));
    yield { type: "dataset", dataset: { key: "files", name: "الملفات", kind: "documents", full: true } };
    const files = await listFiles(root, cfg.recursive !== false, exts);
    let batch: Row[] = [];
    for (const p of files) {
      if (opts.signal?.aborted) return;
      const rel = relative(root, p);
      let st;
      try {
        st = await stat(p);
      } catch {
        continue;
      }
      const filename = basename(p);
      const mimeType = mimeOf(filename);
      batch.push({
        externalId: rel,
        contentHash: `${st.size}:${Math.floor(st.mtimeMs)}`,
        fields: documentFields({ title: titleFromFilename(filename), filename, mimeType, path: p }),
        title: titleFromFilename(filename),
        filename,
        mimeType,
        file: async () => ({ bytes: new Uint8Array(await readFile(p)), filename, mimeType }),
      });
      if (batch.length >= 100) {
        yield { type: "rows", key: "files", rows: batch };
        batch = [];
        if (opts.limitPages) return;
      }
    }
    if (batch.length) yield { type: "rows", key: "files", rows: batch };
  },
};

export const uploadConnector: Connector = {
  kind: "upload",
  secret: "none",
  validate() {
    return null;
  },
  // Uploads arrive through files:add / files:addText / MCP add_record, not through sync.
  async *read(): AsyncGenerator<ReadEvent> {
    yield { type: "log", line: "مصدر رفع: لا شيء للمزامنة، تضاف الملفات والملاحظات مباشرة." };
  },
};

type UrlConfig = { urls: string[] };

export const urlConnector: Connector = {
  kind: "url",
  secret: "none",
  validate(c: unknown) {
    const cfg = c as UrlConfig;
    if (!cfg || !Array.isArray(cfg.urls) || !cfg.urls.length) return "أضف رابطاً واحداً على الأقل.";
    for (const u of cfg.urls) {
      try {
        const x = new URL(String(u));
        if (x.protocol !== "http:" && x.protocol !== "https:") return `الرابط ${u} ليس http أو https.`;
      } catch {
        return `رابط غير صالح: ${u}`;
      }
    }
    return null;
  },
  async *read(cfg: UrlConfig, _secret, opts): AsyncGenerator<ReadEvent> {
    yield { type: "dataset", dataset: { key: "pages", name: "الصفحات", kind: "documents", full: !opts.limitPages } };
    const urls = opts.limitPages ? cfg.urls.slice(0, 5) : cfg.urls;
    for (const url of urls) {
      if (opts.signal?.aborted) return;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "follow" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const ct = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
        const u = new URL(url);
        let filename = decodeURIComponent(basename(u.pathname)) || "page";
        if (!extname(filename)) filename += ct.includes("pdf") ? ".pdf" : ct.includes("markdown") ? ".md" : ct.startsWith("text/plain") ? ".txt" : ".html";
        const mimeType = ct || mimeOf(filename);
        const title = (ct.includes("html") ? new TextDecoder().decode(bytes.slice(0, 64_000)).match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1]?.trim() : null) || titleFromFilename(filename);
        yield {
          type: "rows",
          key: "pages",
          rows: [{ externalId: url, contentHash: hashBytes(bytes), fields: documentFields({ title, filename, mimeType, url }), title, filename, mimeType, file: async () => ({ bytes, filename, mimeType }) }],
        };
      } catch (e) {
        yield { type: "failed", key: "pages", count: 1, line: `${url}: ${(e as Error).message}` };
      }
    }
  },
};
