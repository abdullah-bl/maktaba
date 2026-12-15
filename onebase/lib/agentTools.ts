// The library tools the Ask agent's model may call (AGENT_LAYER §2), and the ref registry that
// numbers every chunk the model has seen as [R#]. Tools run as the asking user, through the same
// reads the UI uses, so a private document never leaks into an answer.
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { hybridSearch, type Scope } from "../search";
import type { LlmTool } from "./llm";
import { REF_RE } from "./refs";
import type { RefView, Settings, Step, ToolName } from "./types";

export const AGENT_TOOLS: LlmTool[] = [
  {
    type: "function",
    function: {
      name: "search_library",
      description: "Hybrid search over the library's chunks. Returns numbered passages [R#] with document title, page and section. Use short queries with the words the documents would use; try a second phrasing when results are weak.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "What to look for, in the documents' language." }, limit: { type: "integer", minimum: 1, maximum: 15 } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document",
      description: "Read consecutive passages of one document, from a section or an offset. Use it to see the context around a search result before citing it.",
      parameters: {
        type: "object",
        properties: {
          docId: { type: "string" },
          sectionOrdinal: { type: "integer", description: "Start at this section (from get_document)." },
          offset: { type: "integer", description: "Start at this chunk ordinal." },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
        required: ["docId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_documents",
      description: "List documents in the library (newest first), optionally filtered by a title/keyword substring.",
      parameters: { type: "object", properties: { q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 30 } } },
    },
  },
  {
    type: "function",
    function: {
      name: "get_document",
      description: "One document's card: summary, key points, keywords, sections (with ordinals) and linked documents.",
      parameters: { type: "object", properties: { docId: { type: "string" } }, required: ["docId"] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_document_links",
      description: "Documents related to one document (semantic, citation or manual links) with the reason.",
      parameters: { type: "object", properties: { docId: { type: "string" } }, required: ["docId"] },
    },
  },
];

/** Every chunk the model has seen gets one number for the whole message or report. */
export class RefRegistry {
  readonly refs: RefView[] = [];
  private byChunk = new Map<string, string>();

  add(c: { chunkId: string; docId: string; title: string; text: string; page: number | null; sectionPath: string | null }): string {
    const known = this.byChunk.get(c.chunkId);
    if (known) return known;
    const ref = `R${this.refs.length + 1}`;
    this.byChunk.set(c.chunkId, ref);
    this.refs.push({ ref, chunkId: c.chunkId, docId: c.docId, title: c.title, snippet: c.text.replace(/\s+/g, " ").slice(0, 280), page: c.page, sectionPath: c.sectionPath });
    return ref;
  }

  has(ref: string): boolean {
    return this.refs.some((r) => r.ref === ref);
  }

  /** Drop citations to refs that don't exist; return the cleaned text and the refs it uses, in order. */
  validate(text: string): { text: string; citations: RefView[] } {
    const clean = text.replace(REF_RE, (m, n: string) => (this.has(`R${Number(n)}`) ? `[R${Number(n)}]` : "")).replace(/[ \t]+([.،,؛:])/g, "$1");
    const used = new Set<string>();
    for (const m of clean.matchAll(REF_RE)) used.add(`R${Number(m[1])}`);
    return { text: clean, citations: this.refs.filter((r) => used.has(r.ref)) };
  }
}

export type ToolContext = {
  ctx: Pick<ActionCtx, "runQuery" | "vectorSearch">;
  userId: Id<"users">;
  scope: Scope;
  settings: Settings;
  registry: RefRegistry;
};

const where = (page: number | null, section: string | null) => [page ? `ص ${page}` : null, section].filter(Boolean).join(" · ");

/** Run one tool call. Returns the text the model sees and the Arabic step the user sees. */
export async function runTool(t: ToolContext, name: string, args: Record<string, unknown>): Promise<{ output: string; step: Step; found: number }> {
  const at = Date.now();
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const int = (k: string, d: number, max: number) => {
    const n = Number(args[k]);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : d;
  };
  try {
    switch (name as ToolName) {
      case "search_library": {
        const q = str("query");
        if (!q) return { output: "error: query is empty", step: { tool: "search_library", label: "بحث فارغ", at }, found: 0 };
        const r = await hybridSearch(t.ctx, t.userId, q, { ...t.scope, limit: int("limit", 8, 15), settings: t.settings });
        const lines = r.hits.map((h) => `[${t.registry.add(h)}] «${h.title}» (docId ${h.docId}${where(h.page, h.sectionPath) ? ` · ${where(h.page, h.sectionPath)}` : ""})\n${h.text.slice(0, 1400)}`);
        return {
          output: lines.length ? lines.join("\n\n") : "No results. Try other words, or say the library has nothing on this.",
          step: { tool: "search_library", label: `بحثت عن: ${q} — ${r.hits.length} نتائج`, at },
          found: r.hits.length,
        };
      }
      case "read_document": {
        const docId = str("docId") as Id<"documents">;
        const sectionOrdinal = args.sectionOrdinal === undefined ? undefined : Number(args.sectionOrdinal);
        const r = await t.ctx.runQuery(internal.documents.readAs, {
          userId: t.userId, id: docId, sectionOrdinal: Number.isFinite(sectionOrdinal) ? sectionOrdinal : undefined, offset: args.offset === undefined ? undefined : int("offset", 0, 1e6), limit: int("limit", 12, 20),
        });
        const lines = r.chunks.map((c) => `[${t.registry.add({ ...c, docId, title: r.title })}]${c.sectionPath ? ` (${c.sectionPath})` : ""} ${c.text}`);
        const sec = sectionOrdinal !== undefined ? r.sections.find((s) => s.ordinal === sectionOrdinal)?.title : null;
        return {
          output: `«${r.title}»\n\n${lines.join("\n\n")}${r.nextOffset !== null ? `\n\n(more: offset ${r.nextOffset})` : ""}`,
          step: { tool: "read_document", label: `فتحت: ${r.title}${sec ? ` (${sec})` : ""}`, at },
          found: r.chunks.length,
        };
      }
      case "list_documents": {
        const r = await t.ctx.runQuery(internal.documents.listAs, { userId: t.userId, q: str("q") || undefined, limit: int("limit", 15, 30), collectionId: t.scope.collectionId ?? undefined });
        const items = r.items.filter((d) => !t.scope.docIds?.length || t.scope.docIds.includes(d.id as Id<"documents">));
        return {
          output: items.map((d) => `- «${d.title}» docId ${d.id} · ${d.status}${d.summary ? ` — ${d.summary.slice(0, 200)}` : ""}`).join("\n") || "No documents.",
          step: { tool: "list_documents", label: `استعرضت المستندات${str("q") ? `: ${str("q")}` : ""} — ${items.length}`, at },
          found: items.length,
        };
      }
      case "get_document": {
        const d = await t.ctx.runQuery(internal.documents.getAs, { userId: t.userId, id: str("docId") as Id<"documents"> });
        const out = [
          `«${d.title}» (docId ${d.id}, ${d.pageCount ?? "?"} pages, ${d.collectionName ?? "no collection"})`,
          d.summary ? `Summary: ${d.summary}` : "",
          d.keyPoints.length ? `Key points:\n- ${d.keyPoints.join("\n- ")}` : "",
          d.sections.length ? `Sections (ordinal: title):\n${d.sections.slice(0, 60).map((s) => `${s.ordinal}: ${s.title}`).join("\n")}` : "",
          d.links.length ? `Linked: ${d.links.map((l) => `«${l.title}» (${l.docId})`).join("، ")}` : "",
        ].filter(Boolean).join("\n\n");
        return { output: out, step: { tool: "get_document", label: `اطّلعت على بطاقة: ${d.title}`, at }, found: 1 };
      }
      case "get_document_links": {
        const d = await t.ctx.runQuery(internal.documents.getAs, { userId: t.userId, id: str("docId") as Id<"documents"> });
        return {
          output: d.links.map((l) => `- «${l.title}» docId ${l.docId} · ${l.kind} ${l.score.toFixed(2)}${l.why ? ` — ${l.why}` : ""}`).join("\n") || "No linked documents.",
          step: { tool: "get_document_links", label: `تتبعت روابط: ${d.title} — ${d.links.length}`, at },
          found: d.links.length,
        };
      }
      default:
        return { output: `error: unknown tool ${name}`, step: { tool: "search_library", label: `أداة غير معروفة: ${name}`, at }, found: 0 };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { output: `error: ${msg}`, step: { tool: name as ToolName, label: `تعذّر تنفيذ ${name}`, detail: msg.slice(0, 200), at }, found: 0 };
  }
}
