// HTTP client for the Python model worker (docs/WORKER_API.md). onebase never loads a model.
import { workerToken, workerUrl } from "./env";
import type { ParseResult, WorkerConfig, WorkerHealth } from "./types";

/** Codes the worker sends (worker/src/maktaba_worker/errors.py) plus client-side ones. */
export type WorkerCode =
  | "unauthorized" | "invalid_request" | "too_large" | "unsupported_type"
  | "parse_failed" | "model_not_found" | "overloaded" | "unavailable" | "timeout" | "bad_response";

export class WorkerError extends Error {
  constructor(
    public code: WorkerCode,
    message: string,
    public status = 0,
    public retryable = false,
  ) {
    super(message);
  }
}

export const MAX_TEXTS_PER_EMBED = 64;
export const MAX_CANDIDATES_PER_RERANK = 40;
export const MAX_RERANK_CHARS = 8000;
export const MAX_SYNC_PARSE_BYTES = 25 * 1024 * 1024;

export function isRetryableWorkerError(e: unknown): boolean {
  return e instanceof WorkerError && e.retryable;
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("cancelled");
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => resolve(), ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled")); }, { once: true });
  });
}

async function workerRequest(path: string, init: RequestInit & { timeoutMs?: number; auth?: boolean } = {}): Promise<Response> {
  const { timeoutMs = 30_000, auth = true, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (auth) headers.set("X-Worker-Token", workerToken());
  let res: Response;
  try {
    res = await fetch(workerUrl() + path, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new WorkerError(timedOut ? "timeout" : "unavailable", timedOut ? "the worker did not answer in time" : "the worker is unreachable", 0, true);
  }
  if (!res.ok) {
    let code = "unavailable" as WorkerCode;
    let message = `worker HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } };
      if (j?.error?.code) code = j.error.code as WorkerCode;
      if (j?.error?.message) message = j.error.message;
    } catch {
      /* keep defaults */
    }
    const retryable = res.status >= 500 || res.status === 429 || code === "overloaded" || code === "timeout";
    throw new WorkerError(code, message, res.status, retryable);
  }
  return res;
}

/** GET /health (no auth). Never throws: a dead worker is a normal state. */
export async function workerHealth(): Promise<WorkerHealth> {
  const t0 = Date.now();
  try {
    const res = await workerRequest("/health", { timeoutMs: 4000, auth: false });
    const j = (await res.json()) as { ok?: boolean; version?: string; models?: Record<string, { loaded?: boolean } | undefined> };
    const models: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(j.models ?? {})) models[k] = !!(v && v.loaded);
    return { ok: j.ok !== false, version: j.version ?? null, models, ms: Date.now() - t0 };
  } catch {
    return { ok: false, version: null, models: {}, ms: Date.now() - t0 };
  }
}

/** GET /v1/config — the worker's model catalogue. */
export async function workerConfig(): Promise<WorkerConfig> {
  const res = await workerRequest("/v1/config", { timeoutMs: 8000 });
  return (await res.json()) as WorkerConfig;
}

export type EmbedOutput = { vectors: number[][]; truncated: number[] };

/** POST /v1/embed in batches of <= 64 texts. Vectors are validated against `dims`. */
export async function workerEmbed(
  model: string,
  texts: string[],
  task: "query" | "document",
  dims: number,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<EmbedOutput> {
  const vectors: number[][] = [];
  const truncated: number[] = [];
  const base = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 120_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 120_000);
  for (let i = 0; i < texts.length; i += MAX_TEXTS_PER_EMBED) {
    const slice = texts.slice(i, i + MAX_TEXTS_PER_EMBED);
    const res = await workerRequest("/v1/embed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, texts: slice, task }),
      signal: base,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });
    const j = (await res.json()) as { vectors?: unknown; truncated?: unknown; dimensions?: unknown };
    if (!Array.isArray(j.vectors) || j.vectors.length !== slice.length) {
      throw new WorkerError("bad_response", `embed returned ${Array.isArray(j.vectors) ? j.vectors.length : "no"} vectors for ${slice.length} texts`);
    }
    for (const v of j.vectors) {
      if (!Array.isArray(v) || v.length !== dims) throw new WorkerError("bad_response", `embed returned a vector of length ${Array.isArray(v) ? v.length : "?"}, expected ${dims}`);
      vectors.push((v as unknown[]).map(Number));
    }
    for (const t of Array.isArray(j.truncated) ? (j.truncated as number[]) : []) truncated.push(t + i);
  }
  return { vectors, truncated };
}

/** POST /v1/rerank in batches of <= 40. Returns ref -> score. */
export async function workerRerank(
  model: string,
  query: string,
  candidates: { ref: string; text: string; title?: string }[],
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  for (let i = 0; i < candidates.length; i += MAX_CANDIDATES_PER_RERANK) {
    const slice = candidates.slice(i, i + MAX_CANDIDATES_PER_RERANK).map((c) => ({ ref: c.ref, text: c.text.slice(0, MAX_RERANK_CHARS), ...(c.title ? { title: c.title } : {}) }));
    const res = await workerRequest("/v1/rerank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, query, candidates: slice }),
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });
    const j = (await res.json()) as { scores?: { ref?: string; score?: number }[] };
    for (const s of Array.isArray(j.scores) ? j.scores : []) {
      if (typeof s.ref === "string" && typeof s.score === "number" && Number.isFinite(s.score)) scores.set(s.ref, s.score);
    }
  }
  return scores;
}

export type ParseOptions = { ocr?: "auto" | "force" | "off"; langHint?: "ar" | "en" | null };

/**
 * POST /v1/parse (multipart). > 25 MB answers 202 {jobId}; we then poll
 * GET /v1/jobs/{id} until done/error or `maxMs` passes.
 */
export async function workerParse(
  file: { bytes: Uint8Array; filename: string; contentType: string },
  options: ParseOptions,
  opts: { signal?: AbortSignal; maxMs?: number; onStage?: (stage: string) => void } = {},
): Promise<ParseResult> {
  const form = new FormData();
  form.append("file", new Blob([file.bytes], { type: file.contentType || "application/octet-stream" }), file.filename);
  form.append("options", JSON.stringify(options));
  const res = await workerRequest("/v1/parse", { method: "POST", body: form, signal: opts.signal, timeoutMs: 20 * 60_000 });
  if (res.status === 202) {
    const { jobId } = (await res.json()) as { jobId?: string };
    if (!jobId) throw new WorkerError("bad_response", "parse returned 202 without jobId");
    return await pollJob(jobId, opts);
  }
  return (await res.json()) as ParseResult;
}

async function pollJob(jobId: string, opts: { signal?: AbortSignal; maxMs?: number; onStage?: (stage: string) => void }): Promise<ParseResult> {
  const deadline = Date.now() + (opts.maxMs ?? 40 * 60_000);
  while (Date.now() < deadline) {
    await sleep(1500, opts.signal);
    const res = await workerRequest(`/v1/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 15_000, signal: opts.signal });
    const j = (await res.json()) as { status?: string; stage?: string; result?: ParseResult; error?: string };
    if (j.stage) opts.onStage?.(j.stage);
    if (j.status === "done" && j.result) return j.result;
    if (j.status === "error") throw new WorkerError("parse_failed", j.error || "the worker could not parse the file", 0, false);
  }
  throw new WorkerError("timeout", "the parse job did not finish in time", 0, true);
}
