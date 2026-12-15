// Maktaba as an MCP server at /mcp (CONTRACT §5). An agent connects with that URL; the user signs
// in and approves it on /connect, or makes an API key in Settings. Tools run as that user
// and go through the same functions as the web app, so they see exactly what the user sees.
import { defineMcp, tool } from "onebase/mcp";
import { getAuthUserId } from "onebase/server";
import { v } from "onebase/values";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { askAs } from "./agent";
import { fetchUrlAsDocument } from "./documents";
import { unauthenticated } from "./lib/access";
import { createAs } from "./reports";
import { hybridSearch, toResponse } from "./search";

export default defineMcp({
  name: "Maktaba",
  version: "0.1.0",
  instructions:
    "Maktaba (مكتبة) is the user's local document library, mostly Arabic with some English: PDFs, scans, Word, web pages and notes. " +
    "Use search_library to find passages (query in the documents' language, usually Arabic), read_document to read around a hit, " +
    "and cite passages by their [R#] ref with the document title. ask_library runs the library's own research agent and returns a cited answer; " +
    "generate_report writes a long cited report (minutes). Don't invent content the library does not contain.",
  consentUrl: "/connect",
  scopes: {
    read: "Search and read the library's documents and reports",
    write: "Add documents and link documents together",
    agent: "Ask questions and write reports with the library's language model",
  },
});

async function me(ctx: ActionCtx): Promise<Id<"users">> {
  const id = await getAuthUserId(ctx);
  if (!id) unauthenticated();
  return id as Id<"users">;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const anyObject = v.any();

export const search_library = tool({
  description:
    "Hybrid semantic + keyword search over a local Arabic/English document library. Returns the best passages with a ref (R1, R2…), " +
    "document id and title, page and section, plus the documents they come from. Arabic queries work best with the words the documents would use.",
  scope: "read",
  annotations: { readOnlyHint: true, openWorldHint: false },
  args: { query: v.string(), collectionId: v.optional(v.id("collections")), docId: v.optional(v.id("documents")), limit: v.optional(v.number()), rerank: v.optional(v.boolean()) },
  returns: v.object({
    query: v.string(),
    hits: v.array(v.object({ ref: v.string(), docId: v.string(), title: v.string(), snippet: v.string(), page: v.union(v.number(), v.null()), sectionPath: v.union(v.string(), v.null()), score: v.number() })),
    documents: v.array(v.object({ docId: v.string(), title: v.string(), hitCount: v.number() })),
    tookMs: v.number(),
    degraded: v.array(v.string()),
  }),
  handler: async (ctx, a) => {
    const userId = await me(ctx);
    const r = toResponse(await hybridSearch(ctx, userId, a.query, { collectionId: a.collectionId, docId: a.docId, limit: Math.min(a.limit ?? 10, 30), rerank: a.rerank }));
    return {
      query: r.query,
      hits: r.hits.map((h) => ({ ref: h.ref, docId: h.docId, title: h.title, snippet: h.snippet, page: h.page, sectionPath: h.sectionPath, score: h.score })),
      documents: r.documents.map((d) => ({ docId: d.docId, title: d.title, hitCount: d.hits.length })),
      tookMs: r.tookMs,
      degraded: r.degraded,
    };
  },
});

export const list_documents = tool({
  description: "Lists documents in the library, newest first, with title, status, summary and counts. Filter by collection, status or a title/keyword substring.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { collectionId: v.optional(v.id("collections")), status: v.optional(v.string()), q: v.optional(v.string()), limit: v.optional(v.number()), cursor: v.optional(v.string()) },
  returns: v.object({ items: v.array(anyObject), nextCursor: v.union(v.string(), v.null()) }),
  handler: (ctx, a) => ctx.runQuery(api.documents.list, { ...a, limit: Math.min(a.limit ?? 30, 100) }),
});

export const get_document = tool({
  description: "One document's card: summary, key points, keywords, authors, sections (with ordinals for read_document) and linked documents.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { docId: v.id("documents") },
  returns: v.object({ document: anyObject }),
  handler: async (ctx, { docId }) => {
    const { downloadUrl: _d, cardUrl: _c, figures: _f, ...document } = await ctx.runQuery(api.documents.get, { id: docId });
    return { document };
  },
});

export const read_document = tool({
  description: "Reads a document's text in order, from a section (sectionOrdinal from get_document) or an offset, up to maxChars. Follow `next` to continue.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { docId: v.id("documents"), sectionOrdinal: v.optional(v.number()), offset: v.optional(v.number()), maxChars: v.optional(v.number()) },
  returns: v.object({
    docId: v.string(),
    title: v.string(),
    sectionOrdinal: v.union(v.number(), v.null()),
    content: v.string(),
    chunks: v.array(v.object({ ordinal: v.number(), page: v.union(v.number(), v.null()), sectionPath: v.union(v.string(), v.null()) })),
    next: v.union(v.object({ offset: v.number() }), v.null()),
  }),
  handler: async (ctx, a) => {
    const max = Math.min(Math.max(a.maxChars ?? 6000, 500), 30_000);
    const doc = await ctx.runQuery(api.documents.get, { id: a.docId });
    const r = await ctx.runQuery(api.documents.read, { id: a.docId, sectionOrdinal: a.sectionOrdinal, offset: a.offset, limit: 80 });
    let content = "";
    const used: typeof r.chunks = [];
    for (const c of r.chunks) {
      const piece = c.kind === "heading" ? `\n## ${c.text}\n` : `${c.text}\n\n`;
      if (content.length + piece.length > max && used.length) break;
      content += piece;
      used.push(c);
    }
    const last = used[used.length - 1];
    const more = last && (used.length < r.chunks.length || r.nextOffset !== null);
    return {
      docId: a.docId,
      title: doc.title,
      sectionOrdinal: a.sectionOrdinal ?? null,
      content: content.trim(),
      chunks: used.map((c) => ({ ordinal: c.ordinal, page: c.page, sectionPath: c.sectionPath })),
      next: more ? { offset: last.ordinal + 1 } : null,
    };
  },
});

export const get_document_links = tool({
  description: "Documents related to one document: semantic neighbours and manual links, with a score and a short reason.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { docId: v.id("documents"), limit: v.optional(v.number()) },
  returns: v.object({ items: v.array(v.object({ linkId: v.union(v.string(), v.null()), docId: v.string(), title: v.string(), kind: v.string(), score: v.number(), why: v.union(v.string(), v.null()) })) }),
  handler: async (ctx, { docId, limit }) => {
    const g = await ctx.runQuery(api.graph.get, { centerId: docId, depth: 1, limit: 200 });
    const titles = new Map(g.nodes.map((n) => [n.docId as string, n.title]));
    const items = g.edges
      .filter((e) => e.fromId === docId || e.toId === docId)
      .sort((x, y) => y.score - x.score)
      .slice(0, Math.min(limit ?? 20, 50))
      .map((e) => {
        const other = e.fromId === docId ? e.toId : e.fromId;
        return { linkId: e.linkId, docId: other, title: titles.get(other) ?? "", kind: e.kind, score: e.score, why: e.why };
      });
    return { items };
  },
});

export const get_graph = tool({
  description: "The document graph: documents as nodes, links as edges. Centre it on one document (with depth) or limit it to a collection.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { centerId: v.optional(v.id("documents")), collectionId: v.optional(v.id("collections")), depth: v.optional(v.number()), kinds: v.optional(v.array(v.string())) },
  returns: v.object({ nodes: v.array(anyObject), edges: v.array(anyObject), truncated: v.boolean() }),
  handler: (ctx, a) => ctx.runQuery(api.graph.get, a),
});

export const list_collections = tool({
  description: "The library's collections (named groups of documents) with document counts.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: {},
  returns: v.object({ items: v.array(v.object({ id: v.string(), name: v.string(), description: v.string(), docCount: v.number() })) }),
  handler: (ctx) => ctx.runQuery(api.collections.list, {}),
});

export const library_status = tool({
  description: "Health of the library: worker and language model reachability, document counts and the processing queue.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: {},
  returns: v.object({ ok: v.boolean(), worker: anyObject, llm: anyObject, counts: anyObject, queue: anyObject }),
  handler: (ctx) => ctx.runAction(api.system.health, {}),
});

export const add_document = tool({
  description: "Adds a document to the library from text (Markdown) or from a web URL (exactly one). It is parsed and indexed in the background; poll get_document for status 'ready'.",
  scope: "write",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  args: { title: v.optional(v.string()), text: v.optional(v.string()), url: v.optional(v.string()), collectionId: v.optional(v.id("collections")) },
  returns: v.object({ document: anyObject }),
  handler: async (ctx, a) => {
    const userId = await me(ctx);
    if (!!a.text === !!a.url) throw new Error("Give exactly one of text or url.");
    const { id } = a.text
      ? await ctx.runMutation(api.documents.addText, { title: a.title, text: a.text, collectionId: a.collectionId })
      : await fetchUrlAsDocument(ctx, userId, a.url!, a.collectionId, "mcp");
    const { downloadUrl: _d, cardUrl: _c, figures: _f, ...document } = await ctx.runQuery(api.documents.get, { id });
    return { document };
  },
});

export const link_documents = tool({
  description: "Links two documents by hand, with an optional note saying why they belong together.",
  scope: "write",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  args: { docIdA: v.id("documents"), docIdB: v.id("documents"), note: v.optional(v.string()) },
  returns: v.object({ link: v.object({ id: v.string(), fromId: v.string(), toId: v.string(), note: v.union(v.string(), v.null()) }) }),
  handler: async (ctx, a) => {
    const { id } = await ctx.runMutation(api.links.create, a);
    return { link: { id, fromId: a.docIdA, toId: a.docIdB, note: a.note ?? null } };
  },
});

export const ask_library = tool({
  description:
    "Asks the library's own research agent a question. It searches and reads the library, then answers in the question's language with [R#] citations. " +
    "Slower than search_library (often 20–90 s) but returns a finished, cited answer. Pass history for follow-up questions.",
  scope: "agent",
  annotations: { readOnlyHint: true, openWorldHint: false },
  args: {
    question: v.string(),
    collectionId: v.optional(v.id("collections")),
    docIds: v.optional(v.array(v.id("documents"))),
    history: v.optional(v.array(v.object({ role: v.union(v.literal("user"), v.literal("assistant")), content: v.string() }))),
    model: v.optional(v.string()),
  },
  returns: v.object({ answer: v.string(), status: v.string(), citations: v.array(anyObject), steps: v.array(anyObject), conversationId: v.string() }),
  handler: async (ctx, a) => {
    const userId = await me(ctx);
    const { id: conversationId } = await ctx.runMutation(api.conversations.create, { title: `MCP: ${a.question.slice(0, 50)}` });
    // earlier turns from the agent become this conversation's history
    const question = a.history?.length
      ? `${a.history.slice(-6).map((h) => `${h.role === "user" ? "سؤال سابق" : "إجابة سابقة"}: ${h.content.slice(0, 2000)}`).join("\n\n")}\n\nالسؤال الآن: ${a.question}`
      : a.question;
    const { messageId } = await askAs(ctx, userId, { conversationId, question, model: a.model, collectionId: a.collectionId, docIds: a.docIds });
    const deadline = Date.now() + 7 * 60_000;
    for (;;) {
      await sleep(1000);
      const m = await ctx.runQuery(api.messages.get, { id: messageId });
      if (m.status !== "running" || Date.now() > deadline) {
        return {
          answer: m.status === "done" ? m.content : m.error ?? (m.status === "running" ? "Still writing; open the conversation in Maktaba." : "No answer."),
          status: m.status,
          citations: m.citations,
          steps: m.steps,
          conversationId,
        };
      }
    }
  },
});

export const generate_report = tool({
  description:
    "Writes a cited research report on a topic from the library (plan, search, read, write). Takes minutes: by default it returns at once " +
    "with the report id to poll with get_report; pass wait=true to wait (up to ~9 minutes).",
  scope: "agent",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  args: { topic: v.string(), collectionId: v.optional(v.id("collections")), docIds: v.optional(v.array(v.id("documents"))), title: v.optional(v.string()), wait: v.optional(v.boolean()) },
  returns: v.object({ reportId: v.string(), report: anyObject }),
  handler: async (ctx, a) => {
    const userId = await me(ctx);
    const { id } = await createAs(ctx, userId, { topic: a.topic, collectionId: a.collectionId, docIds: a.docIds, title: a.title });
    let report = await ctx.runQuery(api.reports.get, { id });
    const deadline = Date.now() + 9 * 60_000;
    while (a.wait && (report.status === "queued" || report.status === "running") && Date.now() < deadline) {
      await sleep(2000);
      report = await ctx.runQuery(api.reports.get, { id });
    }
    return { reportId: id, report };
  },
});

export const get_report = tool({
  description: "A report's status, stage and, once ready, its Markdown with numbered sources.",
  scope: "read",
  annotations: { readOnlyHint: true },
  args: { reportId: v.id("reports") },
  returns: v.object({ report: anyObject }),
  handler: async (ctx, { reportId }) => ({ report: await ctx.runQuery(api.reports.get, { id: reportId }) }),
});
