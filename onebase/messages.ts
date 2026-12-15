// Messages of a conversation. The assistant message is written by the agent (agent.ts) while
// the UI polls `get`; `partial` holds the streamed answer until it is done.
import { v } from "onebase/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { own, requireUser, type User } from "./lib/access";
import { notFound } from "./lib/types";

export function messageView(m: Doc<"messages">) {
  return {
    id: m._id,
    conversationId: m.conversationId,
    role: m.role,
    content: m.content,
    status: m.status,
    partial: m.status === "running" ? m.partial ?? null : null,
    steps: m.steps ?? [],
    refs: m.refs ?? [],
    citations: m.citations ?? [],
    model: m.model ?? null,
    latencyMs: m.latencyMs ?? null,
    error: m.error ?? null,
    feedback: m.feedback ?? null,
    createdAt: m.createdAt,
  };
}

async function ownMessage(ctx: Pick<QueryCtx, "db">, user: User, id: Id<"messages">) {
  const m = await ctx.db.get(id);
  if (!m) notFound("الرسالة غير موجودة.");
  own(await ctx.db.get(m.conversationId), user, "الرسالة");
  return m;
}

export const get = query({
  args: { id: v.id("messages") },
  handler: async (ctx, { id }) => messageView(await ownMessage(ctx, await requireUser(ctx), id)),
});

export const cancel = mutation({
  args: { id: v.id("messages") },
  handler: async (ctx, { id }) => {
    const m = await ownMessage(ctx, await requireUser(ctx), id);
    if (m.status !== "running") return;
    // Stop at once for the UI; the agent sees the flag between steps and leaves the row alone.
    await ctx.db.patch(id, { cancelRequested: true, status: "cancelled", content: m.partial ?? "", partial: undefined });
  },
});

export const feedback = mutation({
  args: { id: v.id("messages"), value: v.union(v.literal(1), v.literal(-1), v.literal(0)) },
  handler: async (ctx, { id, value }) => {
    const m = await ownMessage(ctx, await requireUser(ctx), id);
    await ctx.db.patch(m._id, { feedback: value || undefined });
  },
});

/* ------------------------------------------------------------ agent side */

export const state = internalQuery({
  args: { id: v.id("messages") },
  handler: async (ctx, { id }) => {
    const m = await ctx.db.get(id);
    return m ? { status: m.status, cancelled: !!m.cancelRequested || m.status === "cancelled" } : { status: "cancelled" as const, cancelled: true };
  },
});

/** Write agent progress, unless the user cancelled (or deleted) the message meanwhile. */
export const patchRunning = internalMutation({
  args: { id: v.id("messages"), patch: v.any() },
  handler: async (ctx, { id, patch }) => {
    const m = await ctx.db.get(id);
    if (!m || m.status !== "running" || m.cancelRequested) return false;
    // null clears a field: undefined keys would be lost on the way here from the action
    const clean = Object.fromEntries(Object.entries(patch as object).map(([k, x]) => [k, x === null ? undefined : x]));
    await ctx.db.patch(id, clean as Partial<Doc<"messages">>);
    if ((patch as { status?: string }).status && (patch as { status?: string }).status !== "running") {
      const c = await ctx.db.get(m.conversationId);
      if (c) await ctx.db.patch(c._id, { lastMessageAt: Date.now() });
    }
    return true;
  },
});
