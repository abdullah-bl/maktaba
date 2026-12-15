// A stand-in for the Python worker (docs/WORKER_API.md), for running the backend without models
// or a GPU. Embeddings are hashed bags of normalised words and letter trigrams, so passages that
// share words land near each other; rerank scores word overlap; parse splits text on headings and
// blank lines (PDFs through pdftotext). Good enough to exercise every code path, not to judge quality.
//   bun tests/fakes/fake-worker.ts [port=8796]
import { normalize, stripClitic } from "../../onebase/lib/arabic";

const PORT = Number(process.argv[2] ?? process.env.FAKE_WORKER_PORT ?? 8796);
const DIMS: Record<string, number> = { embeddinggemma: 768, "bge-m3": 1024, "qwen3-embedding-4b": 2560, "multilingual-e5-small": 384 };
const TOKEN = process.env.WORKER_TOKEN ?? "";

function words(text: string): string[] {
  return normalize(text).split(" ").filter((w) => w.length >= 2).map((w) => stripClitic(w) ?? w);
}

function hash(s: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function embed(text: string, dims: number): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const w of words(text)) {
    for (const [feat, weight] of [[w, 1], ...[...Array(Math.max(0, w.length - 2)).keys()].map((i) => [w.slice(i, i + 3), 0.35] as [string, number])] as [string, number][]) {
      const h = hash(feat, 7);
      v[h % dims]! += (h & 0x80000000 ? -1 : 1) * weight;
    }
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

type Chunk = { ordinal: number; text: string; page: number | null; sectionPath: string | null; kind: string; tokens: number };

function parseText(md: string, pages: string[] | null) {
  const sections: { ordinal: number; level: number; title: string; pageFrom: number | null; pageTo: number | null }[] = [];
  const chunks: Chunk[] = [];
  const path: string[] = [];
  const blocks: { text: string; page: number | null }[] = [];
  if (pages) pages.forEach((p, i) => p.split(/\n\s*\n/).forEach((b) => blocks.push({ text: b.replace(/\s*\n\s*/g, " ").trim(), page: i + 1 })));
  else md.split(/\n\s*\n/).forEach((b) => blocks.push({ text: b.trim(), page: null }));
  for (const b of blocks) {
    if (!b.text) continue;
    const h = b.text.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      const level = h[1]!.length;
      path.length = level - 1;
      path[level - 1] = h[2]!.trim();
      sections.push({ ordinal: sections.length, level, title: h[2]!.trim(), pageFrom: b.page, pageTo: b.page });
      chunks.push({ ordinal: chunks.length, text: h[2]!.trim(), page: b.page, sectionPath: path.filter(Boolean).join(" › ") || null, kind: "heading", tokens: 8 });
      continue;
    }
    // long blocks are cut near 900 characters on sentence ends
    let rest = b.text;
    while (rest) {
      let cut = rest.length <= 1100 ? rest.length : Math.max(rest.lastIndexOf(". ", 900), rest.lastIndexOf("، ", 900), 600);
      if (cut <= 0) cut = Math.min(rest.length, 900);
      const piece = rest.slice(0, cut + 1).trim();
      rest = rest.slice(cut + 1).trim();
      if (piece) chunks.push({ ordinal: chunks.length, text: piece, page: b.page, sectionPath: path.filter(Boolean).join(" › ") || null, kind: "text", tokens: Math.ceil(piece.length / 4) });
    }
  }
  const all = blocks.map((b) => b.text).join(" ");
  const ar = (all.match(/[؀-ۿ]/g) ?? []).length / Math.max(1, (all.match(/\p{L}/gu) ?? []).length);
  return {
    title: sections[0]?.title ?? null,
    language: ar > 0.5 ? "ar" : "en",
    kind: null,
    arRatio: Math.round(ar * 100) / 100,
    pageCount: pages ? pages.length : null,
    wordCount: all.split(/\s+/).filter(Boolean).length,
    markdown: pages ? blocks.map((b) => b.text).join("\n\n") : md,
    sections,
    chunks,
    figures: [],
    tables: [],
    warnings: [] as string[],
    meta: { parser: "fake-worker" },
  };
}

const json = (v: unknown, status = 200) => Response.json(v, { status });

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/health") return json({ ok: true, version: "fake-0.1", models: Object.fromEntries([...Object.keys(DIMS), "qwen3-reranker-0.6b"].map((m) => [m, { loaded: true }])) });
    if (TOKEN && req.headers.get("x-worker-token") !== TOKEN) return json({ error: { code: "unauthorized", message: "bad token" } }, 401);
    if (path === "/v1/config") {
      return json({ embedModels: Object.entries(DIMS).map(([id, dimensions]) => ({ id, dimensions, loaded: true })), rerankers: [{ id: "qwen3-reranker-0.6b", loaded: true }], parse: { ocrEngines: [] }, limits: { maxTextsPerEmbed: 64 } });
    }
    if (path === "/v1/embed" && req.method === "POST") {
      const b = (await req.json()) as { model: string; texts: string[] };
      const dims = DIMS[b.model];
      if (!dims) return json({ error: { code: "model_unavailable", message: `unknown model ${b.model}` } }, 400);
      return json({ vectors: b.texts.map((t) => embed(t, dims)), truncated: [], dimensions: dims });
    }
    if (path === "/v1/rerank" && req.method === "POST") {
      const b = (await req.json()) as { query: string; candidates: { ref: string; text: string; title?: string }[] };
      const q = new Set(words(b.query));
      return json({
        scores: b.candidates.map((c) => {
          const w = words(`${c.title ?? ""} ${c.text}`);
          const hit = [...q].filter((x) => w.includes(x)).length;
          return { ref: c.ref, score: q.size ? hit / q.size + Math.min(0.1, hit / Math.max(20, w.length)) : 0 };
        }),
      });
    }
    if (path === "/v1/parse" && req.method === "POST") {
      const form = await req.formData();
      const file = form.get("file") as File | null;
      if (!file) return json({ error: { code: "invalid_request", message: "no file" } }, 400);
      const name = file.name.toLowerCase();
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (name.endsWith(".pdf")) {
        const p = Bun.spawn(["pdftotext", "-enc", "UTF-8", "-layout", "-", "-"], { stdin: bytes, stdout: "pipe", stderr: "ignore" });
        const text = (await new Response(p.stdout).text()).replace(/[‪-‮]/g, "");
        const pages = text.split("\f").map((s) => s.replace(/[ \t]{2,}/g, " "));
        if (pages.at(-1)?.trim() === "") pages.pop();
        const r = parseText("", pages);
        if (!r.chunks.length) r.warnings.push("ocr_fallback");
        return json(r);
      }
      if (/\.(md|txt|markdown)$/.test(name)) return json(parseText(new TextDecoder().decode(bytes), null));
      if (/\.html?$/.test(name)) {
        const html = new TextDecoder().decode(bytes);
        const md = html
          .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
          .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, l: string, t: string) => `\n\n${"#".repeat(Number(l))} ${t.replace(/<[^>]+>/g, "")}\n\n`)
          .replace(/<\/(p|div|li|section|article)>/gi, "\n\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
        return json(parseText(md, null));
      }
      return json({ error: { code: "unsupported_type", message: `the fake worker reads pdf, md, txt and html, not ${name}` } }, 415);
    }
    return json({ error: { code: "not_found", message: path } }, 404);
  },
});
console.log(`fake worker on http://127.0.0.1:${PORT}`);
