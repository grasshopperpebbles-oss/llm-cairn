import { describe, it, expect, vi, afterEach } from "vitest";
import { Agent } from "undici";
import { OpenAICompatibleProvider, dispatcherTimeouts } from "../index.js";

// The provider calls undici's own fetch (so fetch and Agent always match). These tests stub
// global fetch, so route undici's fetch through whatever global fetch currently is.
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: (...a: unknown[]) => (globalThis.fetch as any)(...a),
}));

afterEach(() => vi.restoreAllMocks());

const OK = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ARGS = { baseURL: "http://127.0.0.1:1234/v1", model: "local-model" };

describe("OpenAICompatibleProvider", () => {
  it("name is 'openai-compatible' and does not support web search", () => {
    const p = new OpenAICompatibleProvider(ARGS);
    expect(p.name).toBe("openai-compatible");
    expect(p.supportsWebSearch()).toBe(false);
  });

  it("refuses to construct without a baseURL", () => {
    const prev = process.env.OPENAI_COMPATIBLE_BASE_URL;
    delete process.env.OPENAI_COMPATIBLE_BASE_URL;
    expect(() => new OpenAICompatibleProvider({ model: "m" })).toThrow(/requires a baseURL/);
    if (prev !== undefined) process.env.OPENAI_COMPATIBLE_BASE_URL = prev;
  });

  it("refuses to construct without a model", () => {
    const prev = process.env.OPENAI_COMPATIBLE_MODEL;
    delete process.env.OPENAI_COMPATIBLE_MODEL;
    expect(() => new OpenAICompatibleProvider({ baseURL: "http://x/v1" })).toThrow(/requires a model/);
    if (prev !== undefined) process.env.OPENAI_COMPATIBLE_MODEL = prev;
  });

  it("sends an image as a data URL content part", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "a cat" } }], model: "gemma" })
    );
    const p = new OpenAICompatibleProvider(ARGS);
    await p.generate({
      user: "what is this",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image", mediaType: "image/png", data: "AAAA" },
        ],
      }],
    });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.messages).toEqual([{
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    }]);
  });

  it("posts to <baseURL>/chat/completions with the resolved model and stream:false", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({
        choices: [{ message: { content: "hello" } }],
        model: "local-model",
        usage: { prompt_tokens: 5, completion_tokens: 7 },
      })
    );
    const p = new OpenAICompatibleProvider(ARGS);
    const r = await p.generate({ user: "hi", model: "other-model" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://127.0.0.1:1234/v1/chat/completions");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe("other-model");
    expect(body.stream).toBe(false);
    expect(r.text).toBe("hello");
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 7 });
  });

  it("strips a trailing slash from the base URL rather than doubling it", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "x" } }] })
    );
    await new OpenAICompatibleProvider({ ...ARGS, baseURL: "http://127.0.0.1:1234/v1/" }).generate({ user: "hi" });
    expect(String(fetchMock.mock.calls[0][0])).toBe("http://127.0.0.1:1234/v1/chat/completions");
  });

  it("sends no authorization header when no key is configured", async () => {
    const prev = process.env.OPENAI_COMPATIBLE_API_KEY;
    delete process.env.OPENAI_COMPATIBLE_API_KEY;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "x" } }] })
    );
    await new OpenAICompatibleProvider(ARGS).generate({ user: "hi" });
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    if (prev !== undefined) process.env.OPENAI_COMPATIBLE_API_KEY = prev;
  });

  it("sends a bearer token when a key is configured", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "x" } }] })
    );
    await new OpenAICompatibleProvider({ ...ARGS, apiKey: "sk-test" }).generate({ user: "hi" });
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
  });

  // LM Studio rejects `json_object` with a 400 — "'response_format.type' must be
  // 'json_schema' or 'text'" — so json_schema is the default, not json_object.
  it("defaults to a strict json_schema response_format and inlines the schema", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "{}" } }] })
    );
    const p = new OpenAICompatibleProvider(ARGS);
    await p.generate({ user: "hi", jsonSchema: { type: "object" } });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "output", schema: { type: "object" }, strict: true },
    });
    expect(body.messages.at(-1).content).toContain('"type": "object"');
  });

  it("sends json_object when that mode is selected", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "{}" } }] })
    );
    await new OpenAICompatibleProvider({ ...ARGS, jsonMode: "json_object" })
      .generate({ user: "hi", jsonSchema: { type: "object" } });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format).toEqual({ type: "json_object" });
  });

  it("sends no response_format in prompt mode, but still inlines the schema", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "{}" } }] })
    );
    await new OpenAICompatibleProvider({ ...ARGS, jsonMode: "prompt" })
      .generate({ user: "hi", jsonSchema: { type: "object" } });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).not.toHaveProperty("response_format");
    expect(body.messages.at(-1).content).toContain('"type": "object"');
  });

  it("sends no response_format when the request has no schema", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "x" } }] })
    );
    await new OpenAICompatibleProvider(ARGS).generate({ user: "hi" });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).not.toHaveProperty("response_format");
  });

  it("omits temperature and max_tokens when the request does not set them", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      OK({ choices: [{ message: { content: "x" } }] })
    );
    await new OpenAICompatibleProvider(ARGS).generate({ user: "hi" });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("omits usage when the endpoint reports none", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(OK({ choices: [{ message: { content: "x" } }] }));
    const r = await new OpenAICompatibleProvider(ARGS).generate({ user: "hi" });
    expect(r.usage).toBeUndefined();
  });

  it("throws a non-2xx as an Error the orchestrator can map", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("model not found", { status: 404 }));
    const p = new OpenAICompatibleProvider(ARGS);
    await expect(p.generate({ user: "hi" })).rejects.toMatchObject({ status: 404 });
  });

  it("propagates connection failures (ECONNREFUSED — server not started)", async () => {
    const err: any = new Error("connect ECONNREFUSED 127.0.0.1:1234");
    err.code = "ECONNREFUSED";
    vi.spyOn(globalThis, "fetch").mockRejectedValue(err);
    const p = new OpenAICompatibleProvider(ARGS);
    await expect(p.generate({ user: "hi" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("aborts when the caller's signal is already aborted", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((_u, init) => {
      const signal = (init as RequestInit).signal!;
      return signal.aborted
        ? Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        : Promise.resolve(OK({ choices: [{ message: { content: "x" } }] }));
    });
    const p = new OpenAICompatibleProvider(ARGS);
    await expect(p.generate({ user: "hi", signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("OpenAICompatibleProvider fetchImpl", () => {
  it("uses the injected fetchImpl instead of global fetch", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ baseURL: "http://127.0.0.1:1/v1", model: "m", apiKey: "", fetchImpl });
    expect((await p.generate({ user: "x" })).text).toBe("hi");
    expect(urls).toEqual(["http://127.0.0.1:1/v1/chat/completions"]);
  });
});

describe("OpenAICompatibleProvider reasoningEffort", () => {
  const bodyFor = async (extra: object) => {
    let body: any;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await new OpenAICompatibleProvider({ baseURL: "http://127.0.0.1:1/v1", model: "m", apiKey: "", fetchImpl, ...extra }).generate({ user: "x" });
    return body;
  };

  it("sends reasoning_effort when configured", async () => {
    expect((await bodyFor({ reasoningEffort: "medium" })).reasoning_effort).toBe("medium");
  });

  it("sends no reasoning_effort key when not configured", async () => {
    expect(await bodyFor({})).not.toHaveProperty("reasoning_effort");
  });
});

describe("fetch dispatcher timeouts", () => {
  it("dispatcherTimeouts waits at least the full job timeout for headers and body", () => {
    const t = dispatcherTimeouts(1_800_000);
    expect(t.headersTimeout).toBeGreaterThanOrEqual(1_800_000);
    expect(t.bodyTimeout).toBeGreaterThanOrEqual(1_800_000);
  });

  it("passes an undici Agent dispatcher to fetch and reuses it per timeout", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => OK({ choices: [{ message: { content: "ok" } }] }),
    );
    const p = new OpenAICompatibleProvider(ARGS);
    await p.generate({ user: "a", timeoutMs: 1_800_000 });
    await p.generate({ user: "b", timeoutMs: 1_800_000 });
    const d1 = (fetchMock.mock.calls[0][1] as any).dispatcher;
    const d2 = (fetchMock.mock.calls[1][1] as any).dispatcher;
    expect(d1).toBeInstanceOf(Agent);
    expect(d2).toBe(d1);
    await d1.close();
  });

  it("does not add a dispatcher when fetchImpl is injected", async () => {
    const fetchImpl = vi.fn(async () => OK({ choices: [{ message: { content: "ok" } }] }));
    const p = new OpenAICompatibleProvider({ ...ARGS, fetchImpl: fetchImpl as any });
    await p.generate({ user: "a" });
    expect((fetchImpl.mock.calls[0] as any)[1].dispatcher).toBeUndefined();
  });
});
