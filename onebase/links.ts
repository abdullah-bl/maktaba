// Dataset links (CONTRACT §1 Relationships): the rollup behind the data map.
// - field: value overlap between columns (orders.customer_id ⊂ customers.id), FK side → key side
// - entity: datasets that share category values (same field, same normalised value)
// - semantic: record-level semantic links between two datasets, counted
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { type ColumnSet, fieldLinks, type LinkRow } from "./lib/linking";

const VALUE_SAMPLE = 5000;

export const columnValues = internalQuery({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }): Promise<ColumnSet | null> => {
    const d = await ctx.db.get(datasetId);
    if (!d || d.kind !== "table" || !d.schema.length) return null;
    const cols = d.schema.filter((f) => f.type === "string" || f.type === "number");
    const values: Record<string, string[]> = {};
    const sets = new Map(cols.map((c) => [c.name, new Set<string>()]));
    let n = 0;
    for await (const r of ctx.db.query("records").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId))) {
      if (r.removedAt) continue;
      if (++n > VALUE_SAMPLE) break;
      for (const c of cols) {
        const x = r.fields[c.name];
        if (x === null || x === undefined || x === "" || typeof x === "object") continue;
        sets.get(c.name)!.add(String(x).trim());
      }
    }
    for (const [k, s] of sets) values[k] = [...s];
    return { datasetId, key: d.key, name: d.name, rows: Math.min(n, VALUE_SAMPLE), fields: cols.map((c) => ({ name: c.name, role: c.role, type: c.type })), values };
  },
});

export const tableDatasets = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("datasets").collect()).filter((d) => d.kind === "table").map((d) => d._id),
});

export const sourceDatasets = internalQuery({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => (await ctx.db.query("datasets").withIndex("by_source", (q) => q.eq("sourceId", sourceId)).collect()).map((d) => d._id),
});

/** Datasets sharing entities with this one: { otherDatasetId → shared entity count }. */
export const entityOverlap = internalQuery({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }) => {
    const mine = new Set<string>();
    for await (const re of ctx.db.query("recordEntities").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId))) mine.add(re.entityId);
    const shared = new Map<string, Set<string>>();
    for (const entityId of mine) {
      for (const re of await ctx.db.query("recordEntities").withIndex("by_entity", (q) => q.eq("entityId", entityId as Id<"entities">)).take(2000)) {
        if (re.datasetId === datasetId) continue;
        if (!shared.has(re.datasetId)) shared.set(re.datasetId, new Set());
        shared.get(re.datasetId)!.add(entityId);
      }
    }
    return { total: mine.size, others: [...shared.entries()].map(([id, s]) => ({ datasetId: id as Id<"datasets">, count: s.size })) };
  },
});

export const entityCount = internalQuery({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }) => {
    const s = new Set<string>();
    for await (const re of ctx.db.query("recordEntities").withIndex("by_dataset", (q) => q.eq("datasetId", datasetId))) s.add(re.entityId);
    return s.size;
  },
});

/** Semantic record links between this dataset and others, both directions. */
export const semanticOverlap = internalQuery({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }) => {
    const acc = new Map<string, { count: number; sum: number }>();
    const add = (other: string | undefined, score: number) => {
      if (!other || other === datasetId) return;
      const a = acc.get(other) ?? { count: 0, sum: 0 };
      a.count++;
      a.sum += score;
      acc.set(other, a);
    };
    for await (const l of ctx.db.query("links").withIndex("by_fromDataset", (q) => q.eq("fromDatasetId", datasetId).eq("kind", "semantic"))) add(l.toDatasetId, l.score);
    for await (const l of ctx.db.query("links").withIndex("by_toDataset", (q) => q.eq("toDatasetId", datasetId).eq("kind", "semantic"))) add(l.fromDatasetId, l.score);
    return [...acc.entries()].map(([id, a]) => ({ datasetId: id as Id<"datasets">, count: a.count, score: Math.round((a.sum / a.count) * 1000) / 1000 }));
  },
});

const linkV = v.object({
  fromDatasetId: v.id("datasets"),
  toDatasetId: v.id("datasets"),
  kind: v.union(v.literal("field"), v.literal("entity"), v.literal("semantic")),
  fromField: v.union(v.string(), v.null()),
  toField: v.union(v.string(), v.null()),
  score: v.number(),
  count: v.number(),
});

/** Replace every dataset link that touches `datasetId`. */
export const replaceForDataset = internalMutation({
  args: { datasetId: v.id("datasets"), links: v.array(linkV) },
  handler: async (ctx, { datasetId, links }) => {
    for (const l of await ctx.db.query("datasetLinks").withIndex("by_from", (q) => q.eq("fromDatasetId", datasetId)).collect()) await ctx.db.delete(l._id);
    for (const l of await ctx.db.query("datasetLinks").withIndex("by_to", (q) => q.eq("toDatasetId", datasetId)).collect()) await ctx.db.delete(l._id);
    const now = Date.now();
    for (const l of links) {
      if (!(await ctx.db.get(l.fromDatasetId)) || !(await ctx.db.get(l.toDatasetId))) continue;
      await ctx.db.insert("datasetLinks", { ...l, updatedAt: now });
    }
  },
});

export const recomputeDataset = internalAction({
  args: { datasetId: v.id("datasets") },
  handler: async (ctx, { datasetId }) => {
    const links: LinkRow[] = [];
    // field links against every other table dataset, both directions
    const me = await ctx.runQuery(internal.links.columnValues, { datasetId });
    if (me) {
      for (const otherId of await ctx.runQuery(internal.links.tableDatasets, {})) {
        if (otherId === datasetId) continue;
        const other = await ctx.runQuery(internal.links.columnValues, { datasetId: otherId });
        if (!other) continue;
        for (const l of [...fieldLinks(me, other), ...fieldLinks(other, me)]) links.push({ ...l, kind: "field" });
      }
    }
    // entity links
    const ent = await ctx.runQuery(internal.links.entityOverlap, { datasetId });
    for (const o of ent.others) {
      const theirs = await ctx.runQuery(internal.links.entityCount, { datasetId: o.datasetId });
      const score = Math.round((o.count / Math.max(1, Math.min(ent.total, theirs))) * 1000) / 1000;
      links.push({ fromDatasetId: datasetId, toDatasetId: o.datasetId, kind: "entity", fromField: null, toField: null, score, count: o.count });
    }
    // semantic links
    for (const o of await ctx.runQuery(internal.links.semanticOverlap, { datasetId })) {
      links.push({ fromDatasetId: datasetId, toDatasetId: o.datasetId, kind: "semantic", fromField: null, toField: null, score: o.score, count: o.count });
    }
    await ctx.runMutation(internal.links.replaceForDataset, { datasetId, links });
    return links.length;
  },
});

export const recomputeSource = internalAction({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    let n = 0;
    for (const id of await ctx.runQuery(internal.links.sourceDatasets, { sourceId })) n += await ctx.runAction(internal.links.recomputeDataset, { datasetId: id });
    return n;
  },
});
