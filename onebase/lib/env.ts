// Environment access. Everything reads process.env lazily (inside functions), never at
// module load, because onebase loads .env.local itself and functions may be bundled.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
export function defaultWatchedFolder(): string {
  return resolve(resolveHome(envStr("DEFAULT_WATCHED_FOLDER", "~/Documents/مكتبة")));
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

/** Embedding models enabled until the owner changes them (CONTRACT §2 Settings). */
export const DEFAULT_EMBED_MODELS: string[] = ["embeddinggemma", "bge-m3"];

export function defaultSettings(): Settings {
  const providers = envProviders();
  return {
    activeEmbedModels: [...DEFAULT_EMBED_MODELS],
    rerankerEnabled: true,
    rerankerId: DEFAULT_RERANKER,
    linksMinSemantic: 0.55,
    llmProviderId: providers[0]?.id ?? "",
    llmModel: envStr("LLM_DEFAULT_MODEL", "qwen/qwen4-35b-a3b"),
    llmProviders: providers,
    signUpOpen: true,
    allowPrivateUrls: false,
    defaultCollectionId: null,
  };
}

/** Merge a stored settings value on top of the env defaults. Unknown/invalid fields keep the default. */
export function mergeSettings(stored: unknown): Settings {
  const d = defaultSettings();
  if (!stored || typeof stored !== "object") return d;
  const s = stored as Record<string, unknown>;
  const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
  const str = (v: unknown, fb: string) => (typeof v === "string" ? v : fb);
  const providers = Array.isArray(s.llmProviders) && s.llmProviders.length > 0 ? normalizeProviders(s.llmProviders) : d.llmProviders;
  return {
    activeEmbedModels: Array.isArray(s.activeEmbedModels)
      ? (s.activeEmbedModels as unknown[]).filter((x): x is string => typeof x === "string" && isEmbeddingModel(x))
      : d.activeEmbedModels,
    rerankerEnabled: bool(s.rerankerEnabled, d.rerankerEnabled),
    rerankerId: typeof s.rerankerId === "string" || s.rerankerId === null ? s.rerankerId : d.rerankerId,
    linksMinSemantic: typeof s.linksMinSemantic === "number" && Number.isFinite(s.linksMinSemantic) ? s.linksMinSemantic : d.linksMinSemantic,
    llmProviderId: str(s.llmProviderId, d.llmProviderId),
    llmModel: str(s.llmModel, d.llmModel),
    llmProviders: providers,
    signUpOpen: bool(s.signUpOpen, d.signUpOpen),
    allowPrivateUrls: bool(s.allowPrivateUrls, d.allowPrivateUrls),
    defaultCollectionId: typeof s.defaultCollectionId === "string" && s.defaultCollectionId ? s.defaultCollectionId : null,
  };
}

/** Stored providers keep the env's key when the UI saved them without one (secrets stay in env). */
function normalizeProviders(raw: unknown[]): LlmProvider[] {
  const env = new Map(envProviders().map((p) => [p.id, p]));
  const out: LlmProvider[] = [];
  for (const raw_ of raw) {
    if (!raw_ || typeof raw_ !== "object") continue;
    const o = raw_ as Record<string, unknown>;
    const id = str_(o.id);
    const baseUrl = str_(o.baseUrl);
    if (!id || !baseUrl) continue;
    const envP = env.get(id);
    const apiKey = str_(o.apiKey) || envP?.apiKey || "";
    const models = Array.isArray(o.models)
      ? (o.models as unknown[]).flatMap((m) => {
          if (!m || typeof m !== "object") return [];
          const mid = str_((m as Record<string, unknown>).id);
          return mid ? [{ id: mid, label: str_((m as Record<string, unknown>).label) || mid }] : [];
        })
      : envP?.models ?? [];
    out.push({ id, label: str_(o.label) || envP?.label || id, baseUrl, apiKey, models });
  }
  return out.length > 0 ? out : defaultSettings().llmProviders;
}

function str_(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Public form of a provider for someone who may not see keys: apiKey becomes "". */
export function publicProvider(p: LlmProvider): LlmProvider {
  return { ...p, apiKey: "" };
}
