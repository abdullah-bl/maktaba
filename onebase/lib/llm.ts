// OpenAI-compatible chat client (streaming SSE, native tool calls, JSON mode).
// Local reasoning models put their thinking in `delta.reasoning_content` and in
// `usage.completion_tokens_details.reasoning_tokens`; it is never read as answer
// text or as a tool-call argument here.
import type { LlmProvider } from "./types";

export type LlmRole = "system" | "user" | "assistant" | "tool";
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type LlmMessage = { role: LlmRole; content: string; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };
export type LlmTool = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type LlmUsage = { promptTokens: number; completionTokens: number; reasoningTokens: number; totalTokens: number };
export type LlmErrorCode = "unreachable" | "timeout" | "rate_limited" | "bad_request" | "server_error" | "no_key" | "no_model" | "bad_response";

export class LLMError extends Error {
  constructor(
    public code: LlmErrorCode,
    message: string,
    public providerId?: string,
    public model?: string,
    public status = 0,
  ) {
    super(message);
  }
}

export type ChatParams = {
  model: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  toolChoice?: "auto" | "none" | "required";
  maxTokens: number;
  temperature?: number;
  json?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onDelta?: (delta: string) => void;
  /** network-error retries (default 1). Timeouts are never retried. */
  retries?: number;
};

/** Non-streaming chat completion body (the parts read here). */
type CompletionBody = {
  choices?: { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: string | null }[];
  usage?: Record<string, unknown>;
};
/** One SSE chunk of a streaming chat completion (the parts read here). */
type StreamChunk = {
  choices?: { delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: unknown }; finish_reason?: string | null }[];
  usage?: Record<string, unknown>;
};

export type ChatResult = {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: LlmUsage;
  reasoningChars: number;
};

/** Minimum output budget per call: a reasoning model spends part of it thinking. */
export const AGENT_STEP_TOKENS = 2048;
export const FINAL_ANSWER_TOKENS = 4096;
export const REPORT_SECTION_TOKENS = 6144;
export const PLAN_TOKENS = 3072;

export const TIMEOUT = { first: 240_000, tool: 60_000, final: 300_000, report: 300_000 };

const RETRYABLE = new Set<LlmErrorCode>(["unreachable", "rate_limited", "server_error", "bad_response"]);

export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]" || h === "0.0.0.0";
  } catch {
    return false;
  }
}

function netError(e: unknown, provider: LlmProvider, model: string): LLMError {
  const name = e instanceof Error ? e.name : "";
  if (name === "TimeoutError") return new LLMError("timeout", "the model did not answer in time", provider.id, model);
  return new LLMError("unreachable", `cannot reach the model provider (${e instanceof Error ? e.message : String(e)})`, provider.id, model);
}

function readUsage(j: { usage?: Record<string, unknown> | null } | null): LlmUsage | null {
  const u = j?.usage;
  if (!u || typeof u !== "object") return null;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : undefined);
  const details = u.completion_tokens_details as Record<string, unknown> | undefined;
  const pt = n("prompt_tokens") ?? 0;
  const ct = n("completion_tokens") ?? 0;
  const rt = typeof details?.reasoning_tokens === "number" ? details.reasoning_tokens : 0;
  return { promptTokens: pt, completionTokens: ct, reasoningTokens: rt, totalTokens: n("total_tokens") ?? pt + ct };
}

function mergeToolCalls(acc: Map<number, { id: string; name: string; args: string }>, list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const tc of list as { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]) {
    if (!tc || typeof tc !== "object") continue;
    const i = typeof tc.index === "number" ? tc.index : 0;
    const cur = acc.get(i) ?? { id: "", name: "", args: "" };
    if (tc.id) cur.id += tc.id;
    if (tc.function?.name) cur.name += tc.function.name;
    if (typeof tc.function?.arguments === "string") cur.args += tc.function.arguments;
    acc.set(i, cur);
  }
}

function toolCallsOf(acc: Map<number, { id: string; name: string; args: string }>): ToolCall[] {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => c.name)
    .map(([i, c]) => ({ id: c.id || `call_${i}`, type: "function" as const, function: { name: c.name, arguments: c.args || "{}" } }));
}

async function chatOnce(provider: LlmProvider, p: ChatParams): Promise<ChatResult> {
  const timeout = AbortSignal.timeout(p.timeoutMs ?? 120_000);
  const signal = p.signal ? AbortSignal.any([timeout, p.signal]) : timeout;
  const body: Record<string, unknown> = {
    model: p.model,
    messages: p.messages,
    max_tokens: p.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (p.tools?.length) {
    body.tools = p.tools;
    body.tool_choice = p.toolChoice ?? "auto";
  }
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.json) body.response_format = { type: "json_object" };

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  let res: Response;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal });
  } catch (e) {
    throw netError(e, provider, p.model);
  }

  if (!res.ok) {
    let detail = "";
    let errCode = "";
    try {
      // OpenAI-style servers send { error: { message } }; LM Studio sends { error: "…" }.
      const j = (await res.json()) as { error?: string | { message?: string; code?: string; type?: string } };
      if (typeof j?.error === "string") detail = j.error;
      else {
        detail = j?.error?.message ?? "";
        errCode = j?.error?.code ?? j?.error?.type ?? "";
      }
    } catch {
      /* ignore */
    }
    const msg = detail || `the model provider answered HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new LLMError("bad_request", `the model provider rejected the request: ${msg}`, provider.id, p.model, res.status);
    if (res.status === 429) throw new LLMError("rate_limited", msg, provider.id, p.model, res.status);
    if (res.status >= 500) throw new LLMError("server_error", msg, provider.id, p.model, res.status);
    if (/model/i.test(msg + errCode) && /not|invalid|unknown|does not/i.test(msg + errCode)) throw new LLMError("no_model", msg, provider.id, p.model, res.status);
    throw new LLMError("bad_request", msg, provider.id, p.model, res.status);
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    let j: CompletionBody | null = null;
    try {
      j = (await res.json()) as CompletionBody | null;
    } catch {
      throw new LLMError("bad_response", "the model provider returned a non-JSON body", provider.id, p.model, res.status);
    }
    const choice = j?.choices?.[0];
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    const acc = new Map<number, { id: string; name: string; args: string }>();
    mergeToolCalls(acc, choice?.message?.tool_calls);
    if (content) p.onDelta?.(content);
    return {
      content,
      toolCalls: toolCallsOf(acc),
      finishReason: choice?.finish_reason ?? null,
      usage: readUsage(j) ?? { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      reasoningChars: 0,
    };
  }

  // --- SSE ---
  if (!res.body) throw new LLMError("bad_response", "the model provider returned an empty stream", provider.id, p.model);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoningChars = 0;
  let finishReason: string | null = null;
  let usage: LlmUsage | null = null;
  const acc = new Map<number, { id: string; name: string; args: string }>();

  const handle = (data: string): boolean => {
    if (!data || data === "[DONE]") return data === "[DONE]";
    let j: StreamChunk | null = null;
    try {
      j = JSON.parse(data) as StreamChunk | null;
    } catch {
      return false; // a keep-alive or a torn frame: skip it
    }
    const choice = j?.choices?.[0];
    const delta = choice?.delta;
    if (typeof delta?.content === "string" && delta.content) {
      content += delta.content;
      p.onDelta?.(delta.content);
    }
    for (const k of ["reasoning_content", "reasoning"] as const) {
      const r = delta?.[k];
      if (typeof r === "string") reasoningChars += r.length;
    }
    if (delta?.tool_calls) mergeToolCalls(acc, delta.tool_calls);
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const u = readUsage(j);
    if (u) usage = u;
    return false;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      let stop = false;
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.startsWith("data:")) stop = handle(line.slice(5).trim()) || stop;
        nl = buffer.indexOf("\n");
      }
      if (stop) break;
    }
    const rest = buffer.trim();
    if (rest.startsWith("data:")) handle(rest.slice(5).trim());
  } catch (e) {
    if (p.signal?.aborted) throw e;
    throw netError(e, provider, p.model);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  const toolCalls = toolCallsOf(acc);
  if (!content && !toolCalls.length && finishReason !== "length") {
    throw new LLMError("bad_response", "the model returned an empty response", provider.id, p.model);
  }
  return {
    content,
    toolCalls,
    finishReason,
    usage: usage ?? { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    reasoningChars,
  };
}

/** One chat completion with retries on network errors only. */
export async function chat(provider: LlmProvider, p: ChatParams): Promise<ChatResult> {
  if (!provider.apiKey && !isLocalUrl(provider.baseUrl)) {
    throw new LLMError("no_key", `provider "${provider.label || provider.id}" has no API key`, provider.id, p.model);
  }
  if (provider.models.length > 0 && !provider.models.some((m) => m.id === p.model)) {
    throw new LLMError("no_model", `model "${p.model}" is not listed for provider "${provider.label || provider.id}"`, provider.id, p.model);
  }
  const attempts = 1 + (p.retries ?? 1);
  let last: LLMError | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await chatOnce(provider, p);
    } catch (e) {
      if (!(e instanceof LLMError)) throw e;
      last = e;
      // Some servers (LM Studio) reject response_format json_object: ask again in plain text,
      // the JSON is still parsed loosely by chatJson.
      if (p.json && e.code === "bad_request" && /response_format/i.test(e.message)) {
        p = { ...p, json: false };
        i--;
        continue;
      }
      if (!RETRYABLE.has(e.code) || i === attempts - 1) throw e;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 1000 * (i + 1));
        p.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled")); }, { once: true });
      });
    }
  }
  throw last ?? new LLMError("bad_response", "no response", provider.id, p.model);
}

/** Defensive JSON.parse of a tool-call argument string or a json-mode answer. */
export function parseJsonLoose<T = unknown>(text: string): T | null {
  const tryParse = (s: string): T | null => {
    try {
      return JSON.parse(s) as T;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct !== null) return direct;
  let s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  let v = tryParse(s);
  if (v !== null) return v;
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    s = s.slice(a, b + 1);
    v = tryParse(s);
    if (v !== null) return v;
    v = tryParse(s.replace(/,\s*([}\]])/g, "$1").replace(/[\u201C\u201D]/g, '"'));
    if (v !== null) return v;
  }
  return null;
}

/** JSON-mode call: parse defensively, retry once with an explicit reminder. */
export async function chatJson<T>(provider: LlmProvider, p: ChatParams): Promise<{ value: T; result: ChatResult }> {
  const attempt = async (messages: LlmMessage[]): Promise<{ value: T; result: ChatResult }> => {
    const result = await chat(provider, { ...p, messages, json: true });
    const value = parseJsonLoose<T>(result.content);
    if (value === null || value === undefined) throw new LLMError("bad_response", "the model did not return valid JSON", provider.id, p.model);
    return { value, result };
  };
  try {
    return await attempt(p.messages);
  } catch (e) {
    if (e instanceof LLMError && (e.code === "timeout" || e.code === "no_key" || e.code === "no_model" || e.code === "bad_request")) throw e;
    const last = p.messages[p.messages.length - 1];
    const retryMessages: LlmMessage[] = [
      ...p.messages,
      { role: "assistant", content: e instanceof LLMError && e.code === "bad_response" ? "" : (last?.content ?? "").slice(0, 200) },
      { role: "user", content: "Return only JSON. No prose, no code fence." },
    ];
    return await attempt(retryMessages);
  }
}

/** Find the provider that serves `model` (a model may be listed by several providers). */
export function findProvider(providers: LlmProvider[], model: string): LlmProvider | null {
  return providers.find((p) => p.models.some((m) => m.id === model)) ?? null;
}

/** Ids that are embedding / reranking models, not chat models (LM Studio and vLLM list them all). */
const NOT_CHAT = /(^|[-_/.])(embed|embedding|embeddings|rerank|reranker|bge-m3|e5|gte|colbert|whisper|tts)([-_/.]|$)/i;

export type ModelList = { ok: boolean; ms: number; error: string | null; models: { id: string; label: string }[] };

/**
 * The provider's chat models from GET {baseUrl}/models (OpenAI shape `{data: [{id}]}`; LM Studio, vLLM,
 * Ollama's /v1 and hosted APIs all answer it). Never throws. Embedding and reranker ids are left out.
 */
export async function listModels(provider: Pick<LlmProvider, "baseUrl" | "apiKey">, timeoutMs = 5000): Promise<ModelList> {
  const t0 = Date.now();
  const fail = (error: string): ModelList => ({ ok: false, ms: Date.now() - t0, error, models: [] });
  try {
    const headers: Record<string, string> = {};
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return fail(res.status === 401 || res.status === 403 ? `HTTP ${res.status}: check the API key` : `HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    if (!Array.isArray(body?.data)) return fail("the server did not return a model list");
    const ids = (body.data as { id?: unknown }[]).map((m) => (typeof m?.id === "string" ? m.id.trim() : "")).filter(Boolean);
    const models = [...new Set(ids)].filter((id) => !NOT_CHAT.test(id)).sort().map((id) => ({ id, label: id }));
    return { ok: true, ms: Date.now() - t0, error: null, models };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** Cheap reachability probe for the status page. Never throws. */
export async function probeProvider(provider: LlmProvider): Promise<{ ok: boolean; ms: number; error: string | null }> {
  const { ok, ms, error } = await listModels(provider);
  return { ok, ms, error };
}
