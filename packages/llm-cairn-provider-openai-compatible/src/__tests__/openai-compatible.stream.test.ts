import { describe, it, expect, vi, afterEach } from "vitest";
import { Agent } from "undici";
import { OpenAICompatibleProvider } from "../index.js";

// The provider calls undici's own fetch (so fetch and Agent always match). These tests stub
// global fetch, so route undici's fetch through whatever global fetch currently is.
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: (...a: unknown[]) => (globalThis.fetch as any)(...a),
}));
import type { ProviderStreamChunk } from "@grasshopperpebbles/llm-cairn";

afterEach(() => vi.restoreAllMocks());

const ARGS = { baseURL: "http://127.0.0.1:1234/v1", model: "local-model" };

/** A Response whose body streams the given SSE text in small pieces. */
function sseResponse(text: string, pieces = 7): Response {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (let i = 0; i < text.length; i += pieces) parts.push(enc.encode(text.slice(i, i + pieces)));
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const delta = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;

async function collect(it: AsyncIterable<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const out: ProviderStreamChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe("OpenAICompatibleProvider.stream", () => {
  it("yields one delta chunk per content delta, in order", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(delta("Hel") + delta("lo") + "data: [DONE]\n\n")));
    const p = new OpenAICompatibleProvider(ARGS);
    const chunks = await collect(p.stream!({ user: "hi" }));
    expect(chunks).toEqual([
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
    ]);
  });

  it("requests stream: true from the endpoint", async () => {
    // Without this the server sends one JSON body and nothing streams.
    const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => sseResponse(delta("x") + "data: [DONE]\n\n"));
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider(ARGS);
    await collect(p.stream!({ user: "hi" }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.stream).toBe(true);
    // Usage is omitted from a stream unless it is asked for.
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("does not ask for usage when streamUsage is disabled", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => sseResponse(delta("x") + "data: [DONE]\n\n"));
    vi.stubGlobal("fetch", fetchMock);
    await collect(new OpenAICompatibleProvider({ ...ARGS, streamUsage: false }).stream!({ user: "hi" }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty("stream_options");
  });

  it("never sends stream_options on the non-streaming path", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content: "x" } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await new OpenAICompatibleProvider(ARGS).generate({ user: "hi" });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty("stream_options");
  });

  // This asserts the PARSER forwards a usage frame, nothing more. Whether a server
  // ever sends one depends on the request carrying stream_options, which the test
  // above pins and scripts/verify-streaming-live.mjs proves against a real server.
  it("forwards a usage frame to the caller when one arrives", async () => {
    const usage = `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 11, completion_tokens: 22 } })}\n\n`;
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(delta("hi") + usage + "data: [DONE]\n\n")));
    const p = new OpenAICompatibleProvider(ARGS);
    const chunks = await collect(p.stream!({ user: "hi" }));
    expect(chunks).toContainEqual({ type: "usage", usage: { inputTokens: 11, outputTokens: 22 } });
  });

  it("skips deltas with no content rather than yielding empty text", async () => {
    const roleOnly = `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`;
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(roleOnly + delta("hi") + "data: [DONE]\n\n")));
    const p = new OpenAICompatibleProvider(ARGS);
    const chunks = await collect(p.stream!({ user: "hi" }));
    expect(chunks).toEqual([{ type: "delta", text: "hi" }]);
  });

  it("ignores a malformed data line instead of failing the stream", async () => {
    // A keep-alive or a truncated frame must not lose the rest of the response.
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(delta("a") + "data: {not json\n\n" + delta("b") + "data: [DONE]\n\n")));
    const p = new OpenAICompatibleProvider(ARGS);
    const chunks = await collect(p.stream!({ user: "hi" }));
    expect(chunks).toEqual([
      { type: "delta", text: "a" },
      { type: "delta", text: "b" },
    ]);
  });

  it("throws with the status when the endpoint rejects the request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no such model", { status: 404 })));
    const p = new OpenAICompatibleProvider(ARGS);
    await expect(collect(p.stream!({ user: "hi" }))).rejects.toThrow(/404/);
  });

  it("stops yielding once the caller's signal aborts", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(delta("a") + delta("b") + delta("c") + "data: [DONE]\n\n")));
    const p = new OpenAICompatibleProvider(ARGS);
    const out: ProviderStreamChunk[] = [];
    for await (const c of p.stream!({ user: "hi", signal: controller.signal })) {
      out.push(c);
      controller.abort();
    }
    expect(out).toEqual([{ type: "delta", text: "a" }]);
  });

  it("passes an undici Agent dispatcher on the stream path", async () => {
    const fetchMock = vi.fn(async () => sseResponse("data: [DONE]\n\n"));
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider({ baseURL: "http://127.0.0.1:1234/v1", model: "m" });
    for await (const _ of p.stream({ user: "hi", timeoutMs: 1_800_000 })) { /* drain */ }
    const d = (fetchMock.mock.calls[0] as any)[1].dispatcher;
    expect(d).toBeInstanceOf(Agent);
    await d.close();
  });
});
