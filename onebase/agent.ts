// Ask (AGENT_LAYER §2). `ask` writes the user's message and an empty running assistant message,
// queues `run`, and returns at once; the UI polls messages.get. `run` is a tool loop over an
// OpenAI-compatible model: search, read, then answer with [R#] citations that are checked
// against what the tools actually returned.
import { getAuthUserId } from "onebase/server";
import { onCompleteArgs } from "onebase/components/work-queue";
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { unauthenticated } from "./lib/access";
import { AGENT_TOOLS, RefRegistry, runTool } from "./lib/agentTools";
import { AGENT_STEP_TOKENS, chat, FINAL_ANSWER_TOKENS, findProvider, LLMError, type LlmMessage, TIMEOUT } from "./lib/llm";
import { agentSystem } from "./lib/prompts";
import { badRequest, notFound, type Settings, type Step } from "./lib/types";
import { NEW_TITLE } from "./conversations";
import type { Scope } from "./search";

const MAX_ROUNDS = 6;
const MAX_TOOL_CALLS = 14;
const MAX_MS = 6 * 60_000;
const HISTORY = 6;
const PATCH_EVERY_MS = 300;

export const ask = action({
  args: {
    conversationId: v.id("conversations"),
    question: v.string(),
    model: v.optional(v.string()),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    docIds: v.optional(v.array(v.id("documents"))),
  },
  handler: async (ctx, a): Promise<{ messageId: Id<"messages"> }> => {
    const userId = (await getAuthUserId(ctx)) as Id<"users"> | null;
    if (!userId) unauthenticated();
    return askAs(ctx, userId, a);
  },
});

/** Shared with the MCP ask_library tool. */
export async function askAs(
  ctx: Pick<ActionCtx, "runMutation">,
  userId: Id<"users">,
  a: { conversationId: Id<"conversations">; question: string; model?: string; collectionId?: Id<"collections"> | null; docIds?: Id<"documents">[] },
): Promise<{ messageId: Id<"messages"> }> {
  const question = a.question.trim();
  if (!question) badRequest("اكتب سؤالك.");
  if (question.length > 4000) badRequest("السؤال أطول من 4000 حرف.");
  return ctx.runMutation(internal.agent.start, { userId, ...a, question });
}

export const start = internalMutation({
  args: {
    userId: v.id("users"),
    conversationId: v.id("conversations"),
    question: v.string(),
    model: v.optional(v.string()),
    collectionId: v.optional(v.union(v.id("collections"), v.null())),
    docIds: v.optional(v.array(v.id("documents"))),
  },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.conversationId);
    if (!c || c.ownerId !== a.userId) notFound("المحادثة غير موجودة.");
    const busy = await ctx.db.query("messages").withIndex("by_conversation", (q) => q.eq("conversationId", c._id)).order("desc").first();
    if (busy?.status === "running") badRequest("ما زالت الإجابة السابقة قيد الكتابة.");
    const now = Date.now();
    await ctx.db.insert("messages", { conversationId: c._id, role: "user", content: a.question, status: "done", createdAt: now });
    const messageId = await ctx.db.insert("messages", { conversationId: c._id, role: "assistant", content: "", status: "running", model: a.model, steps: [], refs: [], citations: [], createdAt: now + 1 });
    await ctx.db.patch(c._id, {
      messageCount: c.messageCount + 2,
      lastMessageAt: now,
      ...(c.title === NEW_TITLE ? { title: a.question.replace(/\s+/g, " ").slice(0, 60) } : {}),
    });
    await ctx.components.agent.enqueueAction({
      fn: internal.agent.run,
      args: { messageId, userId: a.userId, collectionId: a.collectionId ?? null, docIds: a.docIds ?? null },
      onComplete: internal.agent.settled,
      context: { messageId },
    });
    return { messageId };
  },
});

/** The conversation before this answer: the question and up to HISTORY earlier messages. */
export const context = internalQuery({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messageId);
    if (!m) return null;
    const all = await ctx.db.query("messages").withIndex("by_conversation", (q) => q.eq("conversationId", m.conversationId)).collect();
    const before = all.filter((x) => x.createdAt < m.createdAt && x._id !== m._id);
    const question = before.pop();
    const history = before.filter((x) => x.status === "done" && x.content).slice(-HISTORY).map((x) => ({ role: x.role, content: x.content }));
    return { question: question?.content ?? "", history, model: m.model ?? null };
  },
});

export const scopeLabel = internalQuery({
  args: { collectionId: v.union(v.id("collections"), v.null()), docIds: v.union(v.array(v.id("documents")), v.null()) },
  handler: async (ctx, { collectionId, docIds }) => {
    if (docIds?.length) {
      const titles = [];
      for (const id of docIds.slice(0, 5)) titles.push((await ctx.db.get(id))?.title ?? "");
      return `المستندات المختارة: ${titles.filter(Boolean).map((t) => `«${t}»`).join("، ")}${docIds.length > 5 ? "…" : ""}`;
    }
    if (collectionId) return `مجموعة «${(await ctx.db.get(collectionId))?.name ?? ""}»`;
    return null;
  },
});

/** If the queued run itself crashed, don't leave the message spinning. */
export const settled = internalMutation({
  args: onCompleteArgs(v.object({ messageId: v.id("messages") })),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "failed") console.error(`answer run failed: ${result.error}`);
    const m = await ctx.db.get(context.messageId);
    if (m?.status === "running" && result.kind !== "success") {
      await ctx.db.patch(m._id, { status: "error", error: "توقفت الإجابة بسبب خطأ غير متوقع.", content: m.partial ?? "", partial: undefined });
    }
  },
});

const today = () => new Intl.DateTimeFormat("ar", { dateStyle: "long" }).format(new Date());

export const run = internalAction({
  args: { messageId: v.id("messages"), userId: v.id("users"), collectionId: v.union(v.id("collections"), v.null()), docIds: v.union(v.array(v.id("documents")), v.null()) },
  handler: async (ctx, a): Promise<void> => {
    const started = Date.now();
    const settings: Settings = await ctx.runQuery(internal.settings.load, {});
    const conv = await ctx.runQuery(internal.agent.context, { messageId: a.messageId });
    if (!conv) return;
    const model = conv.model || settings.llmModel;
    const provider = findProvider(settings.llmProviders, model);
    const patch = (p: Record<string, unknown>) => ctx.runMutation(internal.messages.patchRunning, { id: a.messageId, patch: p });
    const finishError = (error: string, content = "") => patch({ status: "error", error, content, partial: null, latencyMs: Date.now() - started });
    if (!provider) return void (await finishError("لم يُضبط نموذج لغوي. أضف مزوّدًا ونموذجًا من الإعدادات."));
    await patch({ model });

    const scope: Scope = { collectionId: a.collectionId, docIds: a.docIds };
    const label = await ctx.runQuery(internal.agent.scopeLabel, { collectionId: a.collectionId, docIds: a.docIds });
    const registry = new RefRegistry();
    const steps: Step[] = [];
    const messages: LlmMessage[] = [
      { role: "system", content: agentSystem(label, today()) },
      ...conv.history.map((h) => ({ role: h.role, content: h.content }) as LlmMessage),
      { role: "user", content: conv.question },
    ];

    // Stream the answer into `partial`, a patch at most every 300 ms.
    let streamed = "";
    let lastPatch = 0;
    let pending: Promise<unknown> = Promise.resolve();
    const onDelta = (d: string) => {
      streamed += d;
      const now = Date.now();
      if (now - lastPatch >= PATCH_EVERY_MS) {
        lastPatch = now;
        const text = streamed;
        pending = pending.then(() => patch({ partial: text })).catch(() => undefined);
      }
    };
    const cancelled = async () => (await ctx.runQuery(internal.messages.state, { id: a.messageId })).cancelled;

    let toolCalls = 0;
    let found = 0;
    let searched = false;
    try {
      for (let round = 0; ; round++) {
        if (await cancelled()) return;
        const outOfBudget = round >= MAX_ROUNDS || toolCalls >= MAX_TOOL_CALLS || Date.now() - started > MAX_MS;
        streamed = "";
        const res = await chat(provider, {
          model,
          messages,
          tools: outOfBudget ? undefined : AGENT_TOOLS,
          toolChoice: outOfBudget ? undefined : round === 0 && !a.docIds?.length ? "required" : "auto",
          maxTokens: outOfBudget ? FINAL_ANSWER_TOKENS : Math.max(AGENT_STEP_TOKENS, FINAL_ANSWER_TOKENS),
          temperature: 0.2,
          timeoutMs: round === 0 ? TIMEOUT.first : TIMEOUT.final,
          onDelta,
        }).catch(async (e) => {
          // Some servers refuse tool_choice "required": retry once with "auto".
          if (round === 0 && e instanceof LLMError && e.code === "bad_request") {
            return chat(provider, { model, messages, tools: AGENT_TOOLS, toolChoice: "auto", maxTokens: FINAL_ANSWER_TOKENS, temperature: 0.2, timeoutMs: TIMEOUT.first, onDelta });
          }
          throw e;
        });
        await pending;

        if (!res.toolCalls.length || outOfBudget) {
          let content = res.content.trim();
          if (!content) throw new LLMError("bad_response", "empty answer", provider.id, model);
          if (searched && found === 0 && !registry.refs.length) {
            content = content.replace(/\[R\d+\]/g, "");
          }
          const { text, citations } = registry.validate(content);
          await patch({ status: "done", content: text, partial: null, citations, refs: registry.refs, steps, toolCalls, latencyMs: Date.now() - started });
          return;
        }

        messages.push({ role: "assistant", content: res.content || "", tool_calls: res.toolCalls });
        for (const call of res.toolCalls) {
          if (toolCalls >= MAX_TOOL_CALLS) {
            messages.push({ role: "tool", tool_call_id: call.id, content: "Tool budget used up. Answer now from what you have." });
            continue;
          }
          toolCalls++;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || "{}");
          } catch {
            /* the tool reports the missing argument */
          }
          const r = await runTool({ ctx, userId: a.userId, scope, settings, registry }, call.function.name, args);
          if (call.function.name === "search_library") searched = true;
          found += r.found;
          steps.push(r.step);
          messages.push({ role: "tool", tool_call_id: call.id, content: r.output });
        }
        if (!(await patch({ steps, refs: registry.refs, toolCalls, partial: null }))) return;
      }
    } catch (e) {
      await pending;
      if (e instanceof Error && e.message === "cancelled") return;
      const msg =
        e instanceof LLMError
          ? e.code === "timeout"
            ? "انتهت مهلة النموذج اللغوي قبل اكتمال الإجابة."
            : e.code === "unreachable"
              ? "تعذّر الوصول إلى خادم النموذج اللغوي. تحقق من تشغيله ومن عنوانه في الإعدادات."
              : e.code === "no_model"
                ? `النموذج «${model}» غير مضاف إلى مزوّده في الإعدادات.`
                : `تعذّرت الإجابة: ${e.message}`
          : `تعذّرت الإجابة: ${e instanceof Error ? e.message : String(e)}`;
      await finishError(msg, streamed);
    }
  },
});
