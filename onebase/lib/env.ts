// Environment access. Everything reads process.env lazily (inside functions), never at
// module load, because onebase loads .env.local itself and functions may be bundled.
import { homedir } from "node:os";
import { join } from "node:path";
import type { LlmProvider, Settings } from "./types";

export const MODELS = {
  embeddinggemma: 768,
  "bge-m3": 1024,
  "qwen3-embedding-4b": 2560,
  "multilingual-e5-small": 384,
} as const;
export type EmbeddingModel = keyof typeof MODELS;
export const MODEL_IDS = Object.keys(MODELS) as EmbeddingModel[];
export const isEmbeddingModel = (id: string): id is EmbeddingModel => Object.hasOwn(MODELS, id);
/** worker model id -> CONTRACT vector field + index on `chunks`. */
export const MODEL_FIELDS: Record<EmbeddingModel, { field: string; index: string }> = {
  embeddinggemma: { field: "vEmbeddinggemma", index: "by_embeddinggemma" },
  "bge-m3": { field: "vBgeM3", index: "by_bge_m3" },
  "qwen3-embedding-4b": { field: "vQwen3Emb", index: "by_qwen3_emb" },
  "multilingual-e5-small": { field: "vE5Small", index: "by_e5_small" },
};
export const DEFAULT_RERANKER = "qwen3-reranker-0.6b";

export function envStr(name: string, fallback = ""): string {
  const v = process.env[name];
  const s = v === undefined ? "" : String(v).trim();
  return s || fallback;
}

export function resolveHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function workerUrl(): string {
  return envStr("WORKER_URL", "http://127.0.0.1:8796").replace(/\/+$/, "");
}
export function workerToken(): string {
  return envStr("WORKER_TOKEN");
}
export function defaultLlmModel(): string {
  return envStr("LLM_DEFAULT_MODEL", "qwen/qwen4-35b-a3b");
}

/** Providers from LLM_PROVIDERS (JSON array). Malformed JSON -> []. */
export function envProviders(): LlmProvider[] {
  const raw = envStr("LLM_PROVIDERS");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: LlmProvider[] = [];
    for (const p of parsed) {
      if (!p || typeof p !== "object") continue;
      const o = p as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id : "";
      const baseUrl = typeof o.baseUrl === "string" ? o.baseUrl : "";
      if (!id || !baseUrl) continue;
      const models = Array.isArray(o.models)
        ? (o.models as unknown[])
            .map((m) => (m && typeof m === "object" ? { id: String((m as Record<string, unknown>).id ?? ""), label: String((m as Record<string, unknown>).label ?? (m as Record<string, unknown>).id ?? "") } : null))
            .filter((m): m is { id: string; label: string } => !!m && !!m.id)
        : [];
      out.push({ id, label: typeof o.label === "string" ? o.label : id, baseUrl: baseUrl.replace(/\/+$/, ""), apiKey: typeof o.apiKey === "string" ? o.apiKey : "", models });
    }
    return out;
  } catch {
    return [];
  }
}

/** Embedding models enabled until the user changes them. */
export const DEFAULT_EMBED_MODELS: string[] = ["embeddinggemma", "bge-m3"];

export function defaultSettings(): Settings {
  return {
    embeddingModels: [...DEFAULT_EMBED_MODELS],
    rerank: true,
    semanticLinkThreshold: 0.6,
    labelThreshold: 0.5,
    llmModel: envStr("LLM_DEFAULT_MODEL") || null,
  };
}

/** Merge a stored settings value on top of the env defaults. Invalid fields keep the default. */
export function mergeSettings(stored: unknown): Settings {
  const d = defaultSettings();
  if (!stored || typeof stored !== "object") return d;
  const s = stored as Record<string, unknown>;
  const num01 = (x: unknown, fb: number) => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1 ? x : fb);
  return {
    embeddingModels: Array.isArray(s.embeddingModels) ? (s.embeddingModels as unknown[]).filter((x): x is string => typeof x === "string" && isEmbeddingModel(x)) : d.embeddingModels,
    rerank: typeof s.rerank === "boolean" ? s.rerank : d.rerank,
    semanticLinkThreshold: num01(s.semanticLinkThreshold, d.semanticLinkThreshold),
    labelThreshold: num01(s.labelThreshold, d.labelThreshold),
    llmModel: typeof s.llmModel === "string" && s.llmModel ? s.llmModel : s.llmModel === null ? null : d.llmModel,
  };
}

/** Connector secrets: env var names that start with LAKE_SECRET_. Values never leave the server. */
export const SECRET_PREFIX = "LAKE_SECRET_";
export function isSecretRef(name: string): boolean {
  return /^LAKE_SECRET_[A-Za-z0-9_]+$/.test(name);
}
export function secretNames(): string[] {
  return Object.keys(process.env).filter((k) => isSecretRef(k) && !!String(process.env[k] ?? "").trim()).sort();
}
export function secretValue(name: string | null | undefined): string | null {
  if (!name) return null;
  if (!isSecretRef(name)) return null;
  const v = process.env[name];
  return v === undefined || v === "" ? null : String(v);
}

export function appPort(): number {
  return Number(envStr("PORT", "8791")) || 8791;
}
