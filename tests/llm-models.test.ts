import { afterAll, expect, test } from "bun:test";
import { listModels, probeProvider } from "../onebase/lib/llm";

// A fake OpenAI-compatible server: LM Studio lists chat and embedding models together.
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/locked/v1/models") {
      return req.headers.get("authorization") === "Bearer k1"
        ? Response.json({ data: [{ id: "gpt-x" }] })
        : new Response("no", { status: 401 });
    }
    if (url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [
          { id: "qwen/qwen4-35b-a3b" }, { id: "text-embedding-bge-m3" }, { id: "google/gemma-4-12b" },
          { id: "Qwen/Qwen3-Reranker-0.6B" }, { id: "qwen/qwen4-35b-a3b" }, { id: "intfloat/multilingual-e5-small" },
        ],
      });
    }
    if (url.pathname === "/html/v1/models") return new Response("<html>", { headers: { "content-type": "text/html" } });
    return new Response("not found", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

test("lists chat models only, sorted, without duplicates", async () => {
  const r = await listModels({ baseUrl: `${base}/v1/`, apiKey: "" });
  expect(r.ok).toBe(true);
  expect(r.models.map((m) => m.id)).toEqual(["google/gemma-4-12b", "qwen/qwen4-35b-a3b"]);
});

test("sends the key and names a rejected one", async () => {
  expect((await listModels({ baseUrl: `${base}/locked/v1`, apiKey: "k1" })).models).toEqual([{ id: "gpt-x", label: "gpt-x" }]);
  const r = await listModels({ baseUrl: `${base}/locked/v1`, apiKey: "wrong" });
  expect(r.ok).toBe(false);
  expect(r.error).toContain("API key");
});

test("never throws on a bad server", async () => {
  expect((await listModels({ baseUrl: `${base}/html/v1`, apiKey: "" })).error).toContain("model list");
  expect((await listModels({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "" }, 1000)).ok).toBe(false);
  const p = await probeProvider({ id: "x", label: "x", baseUrl: `${base}/v1`, apiKey: "", models: [] });
  expect(p.ok).toBe(true);
});
