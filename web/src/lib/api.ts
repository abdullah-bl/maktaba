/*
 * api.ts — the one door between the app and the backend.
 *
 * Every read and write the UI makes goes through this module; no other file calls fetch().
 * The types come from docs/CONTRACT.md §2–§3, so when the real onebase server replaces the
 * mock only the TRANSPORT section below changes.
 *
 * Transport (from ~/code/onebase/docs/client-protocol.md and src/client/index.ts):
 *   POST /api/query | /api/mutation | /api/action   { path: "ns:fn", args }
 *        → { status: "success", value } | { status: "error", errorMessage, errorData }
 *   POST /api/auth/signin   { provider, params: { flow, email, password }, redirectTo } → { token }
 *   POST /api/auth/signout
 *
 * onebase answers every /api/* path itself, so Maktaba has no HTTP routes of its own there:
 * the session (account:me), sign-up (account:signUp) and report exports (reports:exportFile)
 * are ordinary functions.
 */
import type {
  Collection,
  ConversationSummary,
  DocDetail,
  DocStatus,
  DocSummary,
  Graph,
  Health,
  HistoryItem,
  Message,
  ReaderPage,
  Ref,
  Report,
  SearchResponse,
  SessionUser,
  Settings,
  WatchedFolder,
} from "./types";

export class ApiError extends Error {
  code: string | null;
  data: unknown;
  constructor(message: string, code: string | null = null, data: unknown = null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.data = data;
  }
}

/** True when the error means "the backend could not be reached", for the offline state. */
export function isNetworkError(e: unknown): boolean {
  return e instanceof ApiError && e.code === "network";
}

/* ------------------------------------------------------------------ transport */

type Method = "query" | "mutation" | "action";
const TOKEN_KEY = "maktaba.session";

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable: the session lasts for this tab only */
  }
}

const sessionListeners = new Set<(user: SessionUser | null) => void>();
let sessionRequest: Promise<SessionUser | null> | null = null;

async function send(url: string, init: RequestInit = {}): Promise<Response> {
  const token = readToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  try {
    return await fetch(url, { ...init, headers });
  } catch {
    throw new ApiError("تعذّر الوصول إلى الخادم. تحقق من الاتصال ثم أعد المحاولة.", "network");
  }
}

function sessionLost(): never {
  writeToken(null);
  sessionRequest = null;
  for (const l of sessionListeners) l(null);
  throw new ApiError("انتهت الجلسة أو لم يُسجَّل الدخول.", "unauthenticated");
}

async function call<T>(method: Method, path: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await send(`/api/${method}`, { method: "POST", body: JSON.stringify({ path, args }) });
  if (res.status === 401) sessionLost();
  const body = (await res.json().catch(() => null)) as
    | { status: "success"; value: T }
    | { status: "error"; errorMessage?: string; errorData?: { code?: string; message?: string } | null }
    | null;
  if (!body || body.status !== "success") {
    const data = body && "errorData" in body ? body.errorData : null;
    if (data?.code === "unauthenticated" && readToken()) sessionLost();
    throw new ApiError(data?.message ?? body?.errorMessage ?? "حدث خطأ غير متوقع.", data?.code ?? "unknown", data);
  }
  return body.value;
}

/* --------------------------------------------------------------------- session */

export function getSession(): Promise<SessionUser | null> {
  if (!readToken()) return Promise.resolve(null);
  if (!sessionRequest) {
    const request: Promise<SessionUser | null> = call<SessionUser | null>("query", "account:me")
      .then((user) => {
        if (!user) writeToken(null); // the stored token is dead: forget it
        return user;
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "unauthenticated") return null;
        throw e;
      })
      .then((user) => {
        for (const l of sessionListeners) l(user);
        return user;
      })
      .catch((e: unknown) => {
        // Do not cache a failure (e.g. offline at start-up): the next call asks again.
        if (sessionRequest === request) sessionRequest = null;
        throw e;
      });
    sessionRequest = request;
  }
  return sessionRequest;
}

export function onSessionChange(listener: (user: SessionUser | null) => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export async function signIn(email: string, password: string): Promise<SessionUser | null> {
  const res = await send("/api/auth/signin", {
    method: "POST",
    body: JSON.stringify({ provider: "password", params: { flow: "signIn", email, password }, redirectTo: "/" }),
  });
  const body = (await res.json().catch(() => null)) as { token?: string } | null;
  if (!res.ok || !body?.token) throw new ApiError("البريد أو كلمة المرور غير صحيحة.", "auth");
  writeToken(body.token);
  sessionRequest = null;
  return getSession();
}

/**
 * Maktaba's own sign-up (onebase/account.ts): the first account becomes the owner, later
 * ones members, and only while sign-up is open. Then an ordinary sign-in.
 */
export async function signUp(name: string, email: string, password: string): Promise<SessionUser | null> {
  await call<{ ok: true }>("action", "account:signUp", { name, email, password });
  return signIn(email, password);
}

/** Public: whether the library has an owner yet, and whether sign-up is open. */
export function accountStatus(): Promise<{ ownerExists: boolean; signUpOpen: boolean }> {
  return call("query", "account:status");
}

export async function signOut(): Promise<void> {
  try {
    await send("/api/auth/signout", { method: "POST", body: "{}" });
  } catch {
    /* the session is dropped locally either way */
  }
  writeToken(null);
  sessionRequest = null;
  for (const l of sessionListeners) l(null);
}

/* ------------------------------------------------------------------------ mcp */

export type McpRequest = {
  client: { name: string; redirectHost: string };
  server: { name: string };
  scopes: { scope: string; description: string }[];
};
export type McpConnection = { id: string; kind: "oauth" | "key"; name: string | null; clientName: string | null; scopes: string[]; created: number; lastUsed: number | null };

/** onebase's built-in MCP endpoints (docs/mcp.md): consent, connected agents, API keys. */
async function mcpCall<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await send(`/api/mcp/${path}`, body === undefined ? { method } : { method, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; error_description?: string };
  if (res.status === 401) sessionLost();
  if (!res.ok) throw new ApiError(data.error_description ?? data.error ?? "تعذّر إتمام الطلب.", "mcp");
  return data;
}

export const mcp = {
  request: (id: string) => mcpCall<McpRequest>("GET", `request?id=${encodeURIComponent(id)}`),
  authorize: (a: { request: string; approve: boolean; scopes: string[] }) => mcpCall<{ redirect: string }>("POST", "authorize", a),
  connections: async () => (await mcpCall<{ connections: McpConnection[] }>("GET", "connections")).connections,
  revoke: (id: string) => mcpCall<unknown>("POST", "connections/revoke", { id }),
  createKey: (a: { name: string; scopes: string[] }) => mcpCall<{ key: string }>("POST", "keys", a),
};

/* -------------------------------------------------------------------- the api */

export type Stop = () => void;

export const api = {
  documents: {
    list: (a: { collectionId?: string | null; status?: DocStatus; q?: string; limit?: number; cursor?: string | null } = {}) =>
      call<{ items: DocSummary[]; nextCursor: string | null }>("query", "documents:list", { limit: 50, ...a }),
    get: (id: string) => call<DocDetail>("query", "documents:get", { id }),
    read: (a: { id: string; sectionOrdinal?: number; offset?: number; limit?: number }) =>
      call<ReaderPage>("query", "documents:read", { offset: 0, limit: 40, ...a }),
    update: (a: { id: string; title?: string; collectionId?: string | null; tags?: string[]; visibility?: "shared" | "private" }) =>
      call<void>("mutation", "documents:update", a),
    remove: (id: string) => call<void>("mutation", "documents:remove", { id }),
    restore: (id: string) => call<void>("mutation", "documents:restore", { id }),
    retry: (id: string) => call<void>("mutation", "documents:retry", { id }),
    reindex: (id: string) => call<void>("mutation", "documents:reindex", { id }),
    markOpened: (id: string) => call<void>("mutation", "documents:markOpened", { id }),
    addText: (a: { title: string; text: string; collectionId?: string | null }) =>
      call<{ id: string }>("mutation", "documents:addText", a),
    addUrl: (a: { url: string; collectionId?: string | null }) => call<{ id: string }>("action", "documents:addUrl", a),
    /** Signed upload URL → bytes → document id. onProgress gets 0..1 while the bytes travel. */
    upload: async (file: File, a: { title?: string; collectionId?: string | null } = {}, onProgress?: (fraction: number) => void) => {
      const ticket = await call<{ uploadUrl: string; storageId?: string | null; expiresAt: number; method?: string; headers?: Record<string, string> }>(
        "mutation",
        "documents:uploadUrl",
        { filename: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size },
      );
      const uploaded = await sendBytes(ticket, file, onProgress);
      const storageId = uploaded ?? ticket.storageId;
      if (!storageId) throw new ApiError("رفض الخادم الملف المرفوع.", "upload");
      return call<{ id: string }>("mutation", "documents:addUploaded", { storageId, filename: file.name, ...a });
    },
  },

  search: {
    run: (a: { query: string; collectionId?: string | null; docId?: string; models?: string[]; rerank?: boolean; limit?: number; saveHistory?: boolean }) =>
      call<SearchResponse>("action", "search:run", { limit: 20, saveHistory: true, ...a }),
    suggest: (q: string) => call<{ suggestions: string[] }>("query", "search:suggest", { q }),
    recent: (limit = 30) => call<{ items: { query: string; resultCount: number; createdAt: number }[] }>("query", "searches:recent", { limit }),
    clearRecent: () => call<void>("mutation", "searches:clear", {}),
  },

  conversations: {
    list: (a: { limit?: number; cursor?: string | null } = {}) =>
      call<{ items: ConversationSummary[]; nextCursor: string | null }>("query", "conversations:list", { limit: 50, ...a }),
    get: (id: string) => call<{ conversation: ConversationSummary; messages: Message[] }>("query", "conversations:get", { id }),
    create: (title?: string) => call<{ id: string }>("mutation", "conversations:create", { title }),
    rename: (a: { id: string; title: string }) => call<void>("mutation", "conversations:rename", a),
    remove: (id: string) => call<void>("mutation", "conversations:remove", { id }),
  },

  /** Ask. `ask` returns at once; `watch` follows the assistant message until it settles. */
  agent: {
    /** `collectionId` / `docIds` scope the answer (UI_SPEC §6.6 scope selector). */
    ask: (a: { conversationId: string; question: string; model?: string; collectionId?: string | null; docIds?: string[] }) =>
      call<{ messageId: string }>("action", "agent:ask", a),
    cancel: (id: string) => call<void>("mutation", "messages:cancel", { id }),
    feedback: (a: { id: string; value: 1 | -1 }) => call<void>("mutation", "messages:feedback", a),
    watch(id: string, onUpdate: (m: Message) => void, onError: (e: unknown) => void): Stop {
      let stopped = false;
      let timer: number | undefined;
      const tick = async () => {
        try {
          const m = await call<Message>("query", "messages:get", { id });
          if (stopped) return;
          onUpdate(m);
          if (m.status === "running") timer = window.setTimeout(tick, 300);
        } catch (e) {
          if (!stopped) onError(e);
        }
      };
      void tick();
      return () => {
        stopped = true;
        window.clearTimeout(timer);
      };
    },
  },

  reports: {
    list: (limit = 30) => call<{ items: Report[] }>("query", "reports:list", { limit }),
    get: (id: string) => call<Report>("query", "reports:get", { id }),
    create: (a: { topic: string; title?: string; collectionId?: string | null; docIds?: string[]; model?: string }) =>
      call<{ id: string }>("action", "reports:create", a),
    cancel: (id: string) => call<void>("mutation", "reports:cancel", { id }),
    remove: (id: string) => call<void>("mutation", "reports:remove", { id }),
    /** Download an export: the server returns the file's text, saved here through a blob URL. */
    download: async (id: string, format: "md" | "html", fallbackName = "تقرير") => {
      const f = await call<{ filename: string; mime: string; content: string }>("query", "reports:exportFile", { id, format });
      const name = f.filename || `${fallbackName}.${format}`;
      const href = URL.createObjectURL(new Blob([f.content], { type: f.mime }));
      const a = document.createElement("a");
      a.href = href;
      a.download = name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    },
  },

  graph: {
    get: (a: { centerId?: string; collectionId?: string; depth?: number; kinds?: string[]; limit?: number } = {}) =>
      call<Graph>("query", "graph:get", { depth: 1, limit: 150, ...a }),
  },
  links: {
    create: (a: { docIdA: string; docIdB: string; note?: string }) => call<{ id: string }>("mutation", "links:create", a),
    remove: (id: string) => call<void>("mutation", "links:remove", { id }),
  },

  collections: {
    list: () => call<{ items: Collection[] }>("query", "collections:list", {}),
    create: (a: { name: string; description?: string }) => call<{ id: string }>("mutation", "collections:create", a),
    update: (a: { id: string; name?: string; description?: string }) => call<void>("mutation", "collections:update", a),
    remove: (id: string) => call<void>("mutation", "collections:remove", { id }),
  },

  history: {
    recent: (limit = 40) => call<{ items: HistoryItem[] }>("query", "history:recent", { limit }),
    clear: (kinds?: string[]) => call<void>("mutation", "history:clear", kinds ? { kinds } : {}),
  },

  settings: {
    get: () => call<Settings>("query", "settings:get", {}),
    update: (patch: Partial<Settings>) => call<Settings>("mutation", "settings:update", patch),
    /** Owner only. Lists the provider's chat models (GET {baseUrl}/models); apiKey "***" or "" = the stored key. */
    discoverModels: (a: { providerId: string; baseUrl: string; apiKey?: string }) =>
      call<{ ok: boolean; ms: number; error: string | null; models: { id: string; label: string }[] }>("action", "settings:discoverModels", a),
  },

  folders: {
    list: () => call<{ items: WatchedFolder[] }>("query", "watchedFolders:list", {}),
    upsert: (a: { path: string; enabled?: boolean; recursive?: boolean }) => call<{ id: string }>("mutation", "watchedFolders:upsert", a),
    remove: (id: string) => call<void>("mutation", "watchedFolders:remove", { id }),
    scan: () => call<{ added: number; updated: number; removed: number }>("action", "watchedFolders:scan", {}),
  },

  system: {
    health: () => call<Health>("action", "system:health", {}),
    status: () => call<{ health: Health | null; watchedFolders: number; watchedFolderPaths: string[] }>("query", "system:status", {}),
  },
};

export type Api = typeof api;

/* ------------------------------------------------------------------- helpers */

/**
 * Send the bytes to an upload URL (onebase file-storage.md): a POST to the server with
 * local disk, or the `method` / `headers` the ticket names for a direct bucket upload.
 * Resolves to the storageId the server answered with, or null when it sent none.
 */
function sendBytes(
  ticket: { uploadUrl: string; method?: string; headers?: Record<string, string> },
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(ticket.method ?? "POST", ticket.uploadUrl);
    const headers = ticket.headers ?? { "Content-Type": file.type || "application/octet-stream" };
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onerror = () => reject(new ApiError("تعذّر رفع الملف. تحقق من الاتصال ثم أعد المحاولة.", "network"));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError("رفض الخادم الملف المرفوع.", "upload"));
        return;
      }
      onProgress?.(1);
      let storageId: string | null = null;
      try {
        const body = JSON.parse(xhr.responseText) as { storageId?: unknown };
        if (typeof body?.storageId === "string") storageId = body.storageId;
      } catch {
        /* a bucket answers with no JSON body */
      }
      resolve(storageId);
    };
    xhr.send(file);
  });
}

/** Opens a citation `[R#]` in the reader, at the passage it points to. */
export function refHref(r: Ref): string {
  const q = new URLSearchParams({ chunk: r.chunkId });
  return `/doc/${encodeURIComponent(r.docId)}?${q.toString()}`;
}
