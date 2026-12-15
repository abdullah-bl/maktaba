// The document graph (AGENT_LAYER §3): documents as nodes, stored links as edges.
// `cite` and `entity` edges appear once ingest extracts them; today they are semantic + manual.
import { v } from "onebase/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { canSee, requireUser } from "./lib/access";

export const get = query({
  args: {
    centerId: v.optional(v.union(v.id("documents"), v.null())),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    depth: v.optional(v.number()),
    kinds: v.optional(v.array(v.string())),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const docs = new Map<string, Doc<"documents">>();
    for (const d of await ctx.db.query("documents").withIndex("by_createdAt").collect()) {
      if (canSee(d, user) && (!a.collectionId || d.collectionId === a.collectionId)) docs.set(d._id, d);
    }
    const kinds = a.kinds?.length ? new Set(a.kinds) : null;
    let edges = (await ctx.db.query("links").collect()).filter((l) => docs.has(l.fromId) && docs.has(l.toId) && (!kinds || kinds.has(l.kind)));
    let ids = new Set<string>(docs.keys());
    if (a.centerId) {
      if (!docs.has(a.centerId)) return { nodes: [], edges: [], truncated: false };
      const keep = new Set<string>([a.centerId]);
      for (let i = 0; i < Math.min(Math.max(a.depth ?? 1, 1), 3); i++) {
        const frontier = [...keep];
        for (const l of edges) {
          if (frontier.includes(l.fromId)) keep.add(l.toId);
          if (frontier.includes(l.toId)) keep.add(l.fromId);
        }
      }
      ids = keep;
      edges = edges.filter((l) => keep.has(l.fromId) && keep.has(l.toId));
    }
    const degree = new Map<string, number>();
    for (const l of edges) {
      degree.set(l.fromId, (degree.get(l.fromId) ?? 0) + 1);
      degree.set(l.toId, (degree.get(l.toId) ?? 0) + 1);
    }
    const limit = Math.min(Math.max(a.limit ?? 150, 1), 500);
    const ranked = [...ids].sort((x, y) => (y === a.centerId ? 1 : 0) - (x === a.centerId ? 1 : 0) || (degree.get(y) ?? 0) - (degree.get(x) ?? 0));
    const kept = new Set(ranked.slice(0, limit));
    const nodes = [...kept].map((id) => {
      const d = docs.get(id)!;
      return { docId: id as Id<"documents">, title: d.title, status: d.status, collectionId: d.collectionId ?? null, degree: degree.get(id) ?? 0, summary: d.summary ?? null };
    });
    return {
      nodes,
      edges: edges.filter((l) => kept.has(l.fromId) && kept.has(l.toId)).map((l) => ({ linkId: l._id, fromId: l.fromId, toId: l.toId, kind: l.kind, score: l.score, why: l.why ?? l.note ?? null })),
      truncated: ids.size > limit,
    };
  },
});
