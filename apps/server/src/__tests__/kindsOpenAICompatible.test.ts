import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeCompleteRoute } from "../routes/complete.js";
import type { RunCli } from "../lib/cli/adapter.js";
import type { KindsConfig, OpenAICompatibleTarget, CliTarget } from "../lib/kinds/config.js";
import { runKind } from "../lib/kinds/runKind.js";

// The provider calls undici's own fetch; these tests stub global fetch, so route it there.
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: (...a: unknown[]) => (globalThis.fetch as any)(...a),
}));


const KEY = "k".repeat(32);
const MODEL = "local-model";
const BASE = "http://model-host.test:1234/v1";
const oc = (over: Partial<OpenAICompatibleTarget> = {}): OpenAICompatibleTarget => ({ type: "openai-compatible", baseUrl: BASE, model: MODEL, timeoutMs: 5000, ...over });
const heavy: CliTarget = { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 };
const kinds: KindsConfig = { light: oc(), heavy };

const runCli = vi.fn<RunCli>(async () => { throw new Error("CLI must not run"); });
function app() {
  const a = express();
  a.use(express.json({ limit: "8mb" }));
  a.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }));
  a.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, kinds, runCli, runClaude: async () => { throw new Error("must not reach the real claude"); } }));
  return a;
}
const reply = (content: string, extra: object = {}) =>
  new Response(JSON.stringify({ model: "gemma-reply", choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2 }, ...extra }), { status: 200 });
const stubFetch = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const f = vi.fn(impl as any);
  vi.stubGlobal("fetch", f);
  return f;
};
const post = async (body: object, auth = "self") => (await serve(app())).post("/v1/complete").set("Authorization", `Bearer ${auth}`).send(body);

afterEach(() => { vi.unstubAllGlobals(); runCli.mockClear(); });

describe("light kind on an openai-compatible target", () => {
  it("light + self POSTs {baseUrl}/chat/completions with the target model", async () => {
    const f = stubFetch(async () => reply("hi"));
    const r = await post({ user: "go", kind: "light" });
    expect(r.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe(`${BASE}/chat/completions`);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body as string).model).toBe(MODEL);
    expect(r.body).toMatchObject({ text: "hi", providerUsed: "openai-compatible", model: "gemma-reply", kind: "light", attemptCount: 1, fallbackOccurred: false, usage: { inputTokens: 3, outputTokens: 2 } });
  });

  it("model falls back to the target model when the reply has none", async () => {
    stubFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: "x" } }] }), { status: 200 }));
    const r = await post({ user: "go", kind: "light" });
    expect(r.body.model).toBe(MODEL);
    expect(r.body.usage).toBeNull();
  });

  it("a real service key may use light", async () => {
    stubFetch(async () => reply("hi"));
    expect((await post({ user: "go", kind: "light" }, KEY)).status).toBe(200);
  });

  it("fetch rejecting (ENOTFOUND) is 502 TARGET_UNREACHABLE naming model, url and a start hint", async () => {
    const f = stubFetch(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); });
    const r = await post({ user: "go", kind: "light" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_UNREACHABLE");
    expect(r.body.error).toBe(`Light jobs go to ${MODEL} at ${BASE}, which did not answer. Start the model server at ${BASE}.`);
    expect(f).toHaveBeenCalledTimes(1);
    expect(runCli).not.toHaveBeenCalled();
  });

  it("404 is 502 TARGET_MODEL_UNAVAILABLE", async () => {
    const f = stubFetch(async () => new Response("nope", { status: 404 }));
    const r = await post({ user: "go", kind: "light" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_MODEL_UNAVAILABLE");
    expect(r.body.error).toContain(MODEL);
    expect(f).toHaveBeenCalledTimes(1);
    expect(runCli).not.toHaveBeenCalled();
  });

  it("a 400 body naming the model as not found is TARGET_MODEL_UNAVAILABLE", async () => {
    stubFetch(async () => new Response(`model "${MODEL}" not found`, { status: 400 }));
    const r = await post({ user: "go", kind: "light" });
    expect(r.body.code).toBe("TARGET_MODEL_UNAVAILABLE");
  });

  it("other HTTP errors are 502 PROVIDER_ERROR", async () => {
    const f = stubFetch(async () => new Response("boom", { status: 500 }));
    const r = await post({ user: "go", kind: "light" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("PROVIDER_ERROR");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"])("undici %s on the cause is 504 TARGET_TIMEOUT, not unreachable", async (code) => {
    stubFetch(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("timeout"), { code }) }); });
    const r = await post({ user: "go", kind: "light" });
    expect(r.status).toBe(504);
    expect(r.body.code).toBe("TARGET_TIMEOUT");
  });

  it("timeout is 504 TARGET_TIMEOUT", async () => {
    const f = stubFetch((_u, init) => new Promise((_res, rej) => {
      init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const r = await post({ user: "go", kind: "light", timeoutMs: 1000 });
    expect(r.status).toBe(504);
    expect(r.body.code).toBe("TARGET_TIMEOUT");
    expect(f).toHaveBeenCalledTimes(1);
    expect(runCli).not.toHaveBeenCalled();
  });

  it("a fenced JSON reply is unwrapped and parses", async () => {
    stubFetch(async () => reply('```json\n{"a":1}\n```'));
    const r = await post({ user: "go", kind: "light", jsonSchema: { type: "object" } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.text)).toEqual({ a: 1 });
  });

  it("an unparseable JSON reply is 502 BAD_JSON naming the target", async () => {
    const f = stubFetch(async () => reply("sorry, here you go: {nope"));
    const r = await post({ user: "go", kind: "light", jsonSchema: { type: "object" } });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("BAD_JSON");
    expect(r.body.error).toContain(MODEL);
    expect(f).toHaveBeenCalledTimes(1);
    expect(runCli).not.toHaveBeenCalled();
  });

  it("sends an image as a data URL and does not refuse it", async () => {
    const f = stubFetch(async () => reply("a cat"));
    const r = await post({ kind: "light", messages: [{ role: "user", content: [{ type: "text", text: "what" }, { type: "image", mediaType: "image/png", data: "AAAA" }] }] });
    expect(r.status).toBe(200);
    expect(r.body.text).toBe("a cat");
    const body = JSON.parse((f.mock.calls[0][1] as RequestInit).body as string);
    expect(body.messages[0].content).toContainEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
  });

  it("maxConcurrency 1 queues the second call", async () => {
    kinds.light = oc({ maxConcurrency: 1 });
    let inflight = 0, peak = 0;
    stubFetch(async () => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 30)); inflight--; return reply("x"); });
    const a = app();
    const go = async () => (await serve(a)).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "light" });
    await Promise.all([go(), go()]);
    kinds.light = oc();
    expect(peak).toBe(1);
  });
});

describe("openai-compatible target request shape", () => {
  const ENV = { OPENAI_COMPATIBLE_API_KEY: "router-compatible-key", OPENAI_COMPATIBLE_JSON_MODE: "json_object" };
  let saved: Record<string, string | undefined> = {};
  const setEnv = () => { saved = {}; for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } };
  const restoreEnv = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  afterEach(restoreEnv);

  const runWith = (target: OpenAICompatibleTarget, req: Parameters<typeof runKind>[1], fetchImpl: typeof fetch) =>
    runKind("light", req, { kinds: { light: target, heavy }, selfMode: true, blockPaid: false, runCli, fetchImpl, envKeys: {}, defaultTimeoutMs: 5000 });
  const recorder = () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return reply('{"ok":true}'); }) as unknown as typeof fetch;
    return { f, calls, body: (i = 0) => JSON.parse(calls[i].init.body as string), headers: (i = 0) => calls[i].init.headers as Record<string, string> };
  };

  it("uses the injected fetchImpl, not global fetch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("global fetch must not be used"); }));
    const r = recorder();
    await runWith(oc(), { user: "go" }, r.f);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].url).toBe(`${BASE}/chat/completions`);
  });

  it("a text messages request reaches the target as the flattened transcript, never an empty prompt", async () => {
    const r = recorder();
    await runWith(oc(), { messages: [{ role: "user", content: "first ask" }, { role: "assistant", content: "first answer" }, { role: "user", content: "second ask" }] }, r.f);
    const userMsg = r.body().messages.find((m: { role: string }) => m.role === "user");
    expect(userMsg.content).toBe("User: first ask\n\nAssistant: first answer\n\nUser: second ask");
  });

  it("never reads OPENAI_COMPATIBLE_* env: no apiKey means no Authorization, jsonMode defaults to json_schema", async () => {
    setEnv();
    const r = recorder();
    await runWith(oc(), { user: "go", jsonSchema: { type: "object" } }, r.f);
    expect(r.headers()).not.toHaveProperty("authorization");
    expect(JSON.stringify(r.calls[0].init)).not.toContain("router-compatible-key");
    expect(r.body().response_format.type).toBe("json_schema");
  });

  it("the target's own apiKey and jsonMode are used", async () => {
    setEnv();
    const r = recorder();
    await runWith(oc({ apiKey: "target-key", jsonMode: "prompt" }), { user: "go", jsonSchema: { type: "object" } }, r.f);
    expect(r.headers().authorization).toBe("Bearer target-key");
    expect(r.body().response_format).toBeUndefined();
  });
});

describe("named extra kinds and reasoningEffort", () => {
  const withPick = (over: Partial<OpenAICompatibleTarget> = {}): KindsConfig => ({ ...kinds, "summarize": oc(over) });
  const appFor = (k: KindsConfig) => {
    const a = express();
    a.use(express.json({ limit: "8mb" }));
    a.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }));
    a.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, kinds: k, runCli, runClaude: async () => { throw new Error("no"); } }));
    return a;
  };

  it("a configured summarize kind runs and sends reasoning_effort when set", async () => {
    const f = stubFetch(async () => reply("ok"));
    const r = await (await serve(appFor(withPick({ reasoningEffort: "medium" })))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "summarize" });
    expect(r.status).toBe(200);
    expect(r.body.kind).toBe("summarize");
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).reasoning_effort).toBe("medium");
  });

  it("sends no reasoning_effort when the target has none", async () => {
    const f = stubFetch(async () => reply("ok"));
    await (await serve(appFor(withPick()))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "summarize" });
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).not.toHaveProperty("reasoning_effort");
  });

  it("a kind that is not configured is 503 KINDS_NOT_CONFIGURED", async () => {
    const r = await (await serve(appFor(kinds))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "summarize" });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it.each(["constructor"])("prototype name %s is 503 KINDS_NOT_CONFIGURED, not a crash", async (name) => {
    const r = await (await serve(appFor(kinds))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: name });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it("a malformed kind name is 400", async () => {
    const r = await (await serve(appFor(kinds))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "Tag Pick" });
    expect(r.status).toBe(400);
  });
});
