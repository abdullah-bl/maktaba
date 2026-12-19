// A scripted OpenAI-compatible model for exercising the Ask agent, reports and enrichment
// without a real LLM. It follows the protocol, not the meaning:
// - tools offered and no tool result yet → calls search_library with the user's question;
// - after one search → calls read_document on the first docId it saw (if any), then answers;
// - answers cite the refs it saw ([R1], [R2]) and one ref that doesn't exist ([R99]) to test validation;
// - JSON mode → a label taxonomy, an enrichment card or a report plan, depending on the system prompt;
// - streaming when asked. GET /v1/models lists one chat and one embedding model.
//   bun tests/fakes/fake-llm.ts [port=1235]
const PORT = Number(process.argv[2] ?? process.env.FAKE_LLM_PORT ?? 1235);
const MODEL = "fake/librarian-1";

type Msg = { role: string; content: string | null; tool_calls?: unknown[]; tool_call_id?: string };

function reply(body: { stream?: boolean; model: string }, message: { content: string; tool_calls?: unknown[] }) {
  const finish = message.tool_calls?.length ? "tool_calls" : "stop";
  if (!body.stream) {
    return Response.json({ id: "x", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
  }
  const enc = new TextEncoder();
  const parts = message.content ? message.content.match(/.{1,12}/gsu) ?? [] : [];
  const stream = new ReadableStream({
    async start(c) {
      const send = (o: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
      for (const p of parts) {
        send({ choices: [{ index: 0, delta: { content: p }, finish_reason: null }] });
        await Bun.sleep(15);
      }
      if (message.tool_calls?.length) send({ choices: [{ index: 0, delta: { tool_calls: message.tool_calls.map((t, i) => ({ index: i, ...(t as object) })) }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

const call = (name: string, args: unknown) => ({ id: `call_${crypto.randomUUID().slice(0, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } });

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/v1/models") return Response.json({ data: [{ id: MODEL }, { id: "text-embedding-fake" }] });
    if (path !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { model: string; messages: Msg[]; tools?: unknown[]; stream?: boolean; response_format?: unknown };
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const toolResults = body.messages.filter((m) => m.role === "tool").map((m) => m.content ?? "");

    if (body.response_format || /JSON/.test(system)) {
      if (/taxonomy/i.test(system)) {
        return reply(body, { content: JSON.stringify({ labels: [{ name: "عملاء الرياض", description: "سجلات عملاء وطلبات من مدينة الرياض" }, { name: "طلبات ملغاة", description: "طلبات حالتها ملغى" }, { name: "منتجات التمور", description: "طلبات التمر السكري" }] }) });
      }
      if (system.includes("بطاقات تعريف")) {
        return reply(body, { content: JSON.stringify({ summary: "خلاصة تجريبية للمستند من النموذج الوهمي.", keyPoints: ["نقطة أولى", "نقطة ثانية", "نقطة ثالثة"], keywords: ["تجربة", "مكتبة", "بحث", "وثيقة"], questions: ["ما موضوع المستند؟", "من كتبه؟", "متى كُتب؟"], authors: [] }) });
      }
      const topic = user.match(/الموضوع: (.+)/)?.[1] ?? "الموضوع";
      return reply(body, { content: JSON.stringify({ title: `تقرير عن ${topic}`, outline: [{ heading: "الخلفية", searchQueries: [topic] }, { heading: "أبرز ما في المكتبة", searchQueries: [topic.split(" ")[0] ?? topic] }] }) });
    }

    if (body.tools?.length && toolResults.length === 0) return reply(body, { content: "", tool_calls: [call("search_library", { query: user.slice(0, 120) })] });
    if (body.tools?.length && toolResults.length === 1) {
      const docId = toolResults[0]!.match(/docId (\w+)/)?.[1];
      if (docId) return reply(body, { content: "", tool_calls: [call("read_document", { docId, limit: 3 })] });
    }
    const refs = [...new Set(toolResults.join("\n").match(/\[R\d+\]/g) ?? [])].slice(0, 2);
    if (system.includes("قسمًا من تقرير")) {
      const srcRefs = [...new Set(user.match(/\[R\d+\]/g) ?? [])].slice(0, 2);
      return reply(body, { content: `هذا قسم كتبه النموذج الوهمي من المقاطع المرفقة ${srcRefs.join(" ")}. وجملة بمرجع غير موجود [R99].` });
    }
    if (system.includes("خلاصة تنفيذية")) {
      return reply(body, { content: "خلاصة تنفيذية من النموذج الوهمي [R1].\n---\n- سؤال لم تجب عنه المكتبة؟\n- ثغرة في المصادر" });
    }
    const answer = refs.length
      ? `وجدت في المكتبة ما يتصل بسؤالك ${refs[0]}. وهذه جملة ثانية ${refs.at(-1)}. ومرجع مختلق يجب حذفه [R99].`
      : "لا تحتوي المكتبة على ما يجيب عن هذا السؤال.";
    return reply(body, { content: answer });
  },
});
console.log(`fake llm on http://127.0.0.1:${PORT} (model ${MODEL})`);
