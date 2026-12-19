#!/usr/bin/env bun
// stdio ↔ HTTP bridge for Maktaba's MCP endpoint (CONTRACT §0). No dependencies.
// Reads newline-delimited JSON-RPC messages on stdin, POSTs each to $MAKTABA_URL/mcp and writes
// every JSON-RPC response on stdout, one per line. Notifications (HTTP 202) produce no output.
//   MAKTABA_URL=http://127.0.0.1:8791 bun scripts/mcp-stdio.ts
const BASE = (process.env.MAKTABA_URL ?? "http://127.0.0.1:8791").replace(/\/+$/, "");
const ENDPOINT = BASE.endsWith("/mcp") ? BASE : `${BASE}/mcp`;

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const log = (s: string) => process.stderr.write(`[maktaba-mcp] ${s}\n`);

async function forward(line: string): Promise<void> {
  let msg: { id?: unknown } | unknown[];
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const id = Array.isArray(msg) ? null : ((msg as { id?: unknown }).id ?? null);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: line,
    });
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (!text.trim()) return;
    let out: unknown;
    try {
      out = JSON.parse(text);
    } catch {
      if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message: `Maktaba answered HTTP ${res.status}: ${text.slice(0, 200)}` } });
      return;
    }
    if (Array.isArray(out)) for (const o of out) write(o);
    else write(out);
  } catch (e) {
    log(`cannot reach ${ENDPOINT}: ${(e as Error).message}`);
    if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message: `Maktaba is not reachable at ${ENDPOINT}. Start it with: bun run serve` } });
  }
}

// Messages are forwarded in order: a response is written before the next request is sent.
let buf = "";
let chain: Promise<void> = Promise.resolve();
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) chain = chain.then(() => forward(line));
  }
}
if (buf.trim()) chain = chain.then(() => forward(buf.trim()));
await chain;
