import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeCompleteRoute } from "../routes/complete.js";
import { makeStreamRoute } from "../routes/stream.js";
import type { RunCli } from "../lib/cli/adapter.js";
import type { CliTarget, KindsConfig, OpenAICompatibleTarget, ProviderTarget } from "../lib/kinds/config.js";
import { runKind, streamKind, type KindDeps } from "../lib/kinds/runKind.js";

const GPU = "http://192.168.1.50:1234/v1";
const LOCAL = "http://127.0.0.1:11434/v1";
const oc = (baseUrl: string, model: string, over: Partial<OpenAICompatibleTarget> = {}): OpenAICompatibleTarget =>
  ({ type: "openai-compatible", baseUrl, model, timeoutMs: 5000, ...over });
const cli = (over: Partial<CliTarget> = {}): CliTarget => ({ type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2, ...over });
const paid: ProviderTarget = { type: "provider", provider: "gemini", model: "m-1", timeoutMs: 5000 };
const streamOut = (result: string) => [JSON.stringify({ type: "system" }), JSON.stringify({ type: "result", result, usage: { input_tokens: 4, output_tokens: 2 } })].join("\n");

const reply = (content: string, model: string) =>
  new Response(JSON.stringify({ model, choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200 });
const sse = (text: string) =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const reset = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const enc = new TextEncoder();
/** A 200 whose body sends `chunks` and then breaks, as a socket dropped mid-answer does. */
const cutOff = (chunks: string[]) => new Response(new ReadableStream({
  start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); },
  pull(c) { c.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } })); },
}), { status: 200 });
const frame = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
/** A fetch per host: GPU answers with `gpu`, the local host with `local` (defaults to a normal reply). */
function perHost(gpu: (init: RequestInit) => Response | Promise<Response>, local: () => Response = () => reply("from local", "model-local")) {
  const calls: string[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push(new URL(url).host);
    return new URL(url).host === "192.168.1.50:1234" ? gpu(init) : local();
  }) as unknown as typeof fetch;
  return { f, calls };
}

/** A fetch that answers per host: "down" refuses the connection, "nomodel" is a 404, "slow" waits for the abort. */
function hosts(map: Record<string, "down" | "nomodel" | "slow" | "ok" | "stream">) {
  const calls: string[] = [];
  const f = vi.fn(async (url: string, init: RequestInit) => {
    calls.push(url);
    const host = new URL(url).host;
    const how = map[host];
    if (how === "down") throw refused();
    if (how === "nomodel") return new Response("model not found", { status: 404 });
    if (how === "slow") {
      return new Promise<Response>((_res, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    }
    if (how === "stream") return sse(`from ${host}`);
    return reply(`from ${host}`, `model-${host}`);
  });
  return { f: f as unknown as typeof fetch, calls };
}

const runCli = vi.fn<RunCli>(async () => streamOut("from cli"));
const deps = (kinds: KindsConfig, f: typeof fetch, over: Partial<KindDeps> = {}): KindDeps =>
  ({ kinds, selfMode: true, blockPaid: false, runCli, fetchImpl: f, envKeys: {}, defaultTimeoutMs: 5000, ...over });

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "kinds-fallback-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => { runCli.mockClear(); warn?.mockRestore(); });
const quiet = () => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); return warn; };

describe("runKind fallback", () => {
  const kinds = (over: Partial<KindsConfig> = {}): KindsConfig => ({
    light: oc(GPU, "gpu-model", { fallback: "heavy" }),
    heavy: oc(LOCAL, "local-model"),
    ...over,
  });

  it("an unreachable target falls back; kind stays the requested one, fallbackKind names the answer", async () => {
    const log = quiet();
    const { f, calls } = hosts({ "192.168.1.50:1234": "down", "127.0.0.1:11434": "ok" });
    const r = await runKind("light", { user: "go" }, deps(kinds(), f));
    expect(calls).toEqual([`${GPU}/chat/completions`, `${LOCAL}/chat/completions`]);
    expect(r).toMatchObject({ text: "from 127.0.0.1:11434", kind: "light", fallbackKind: "heavy", fallbackOccurred: true, providerUsed: "openai-compatible", model: "model-127.0.0.1:11434" });
    expect(log).toHaveBeenCalledWith("[kind] light -> heavy (TARGET_UNREACHABLE)");
  });

  it("no fallback needed: fallbackOccurred false and no fallbackKind", async () => {
    const { f } = hosts({ "192.168.1.50:1234": "ok" });
    const r = await runKind("light", { user: "go" }, deps(kinds(), f));
    expect(r.fallbackOccurred).toBe(false);
    expect(r.kind).toBe("light");
    expect("fallbackKind" in r).toBe(false);
  });

  it("a target without the model falls back", async () => {
    const log = quiet();
    const { f } = hosts({ "192.168.1.50:1234": "nomodel", "127.0.0.1:11434": "ok" });
    const r = await runKind("light", { user: "go" }, deps(kinds(), f));
    expect(r).toMatchObject({ fallbackOccurred: true, fallbackKind: "heavy" });
    expect(log).toHaveBeenCalledWith("[kind] light -> heavy (TARGET_MODEL_UNAVAILABLE)");
  });

  it("a missing requiresPath falls back without calling the target", async () => {
    const log = quiet();
    const { f, calls } = hosts({ "192.168.1.50:1234": "ok", "127.0.0.1:11434": "ok" });
    const k = kinds({ light: oc(LOCAL, "local-model", { fallback: "heavy", requiresPath: join(dir, "not-attached") }), heavy: oc(GPU, "gpu-model") });
    const r = await runKind("light", { user: "go" }, deps(k, f));
    expect(calls).toEqual([`${GPU}/chat/completions`]);
    expect(r).toMatchObject({ fallbackOccurred: true, fallbackKind: "heavy", model: "model-192.168.1.50:1234" });
    expect(log).toHaveBeenCalledWith("[kind] light -> heavy (TARGET_UNAVAILABLE)");
  });

  it("a missing requiresPath with no fallback is 503 TARGET_UNAVAILABLE naming the path", async () => {
    const { f, calls } = hosts({ "127.0.0.1:11434": "ok" });
    const missing = join(dir, "gone");
    const k = kinds({ light: oc(LOCAL, "local-model", { requiresPath: missing }) });
    await expect(runKind("light", { user: "go" }, deps(k, f))).rejects.toMatchObject({
      status: 503,
      code: "TARGET_UNAVAILABLE",
      message: `Light jobs go to local-model at ${LOCAL}, which needs ${missing}; it isn't there.`,
    });
    expect(calls).toHaveLength(0);
  });

  it("a requiresPath that exists runs the target", async () => {
    const { f } = hosts({ "127.0.0.1:11434": "ok" });
    const k = kinds({ light: oc(LOCAL, "local-model", { fallback: "heavy", requiresPath: dir }) });
    expect((await runKind("light", { user: "go" }, deps(k, f))).fallbackOccurred).toBe(false);
  });

  it("a timeout does not fall back", async () => {
    const { f, calls } = hosts({ "192.168.1.50:1234": "slow", "127.0.0.1:11434": "ok" });
    await expect(runKind("light", { user: "go", timeoutMs: 200 }, deps(kinds(), f))).rejects.toMatchObject({ code: "TARGET_TIMEOUT" });
    expect(calls).toHaveLength(1);
  });

  it("a provider error does not fall back", async () => {
    const f = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(runKind("light", { user: "go" }, deps(kinds(), f))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a chain of two: light -> heavy -> local-cli", async () => {
    const log = quiet();
    const { f } = hosts({ "192.168.1.50:1234": "down", "127.0.0.1:11434": "down" });
    const k: KindsConfig = { light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: oc(LOCAL, "local-model", { fallback: "local-cli" }), "local-cli": cli() };
    const r = await runKind("light", { user: "go" }, deps(k, f));
    expect(r).toMatchObject({ text: "from cli", kind: "light", fallbackKind: "local-cli", fallbackOccurred: true, providerUsed: "self" });
    expect(log.mock.calls.map((c: unknown[]) => c[0])).toEqual(["[kind] light -> heavy (TARGET_UNREACHABLE)", "[kind] heavy -> local-cli (TARGET_UNREACHABLE)"]);
  });

  it("a paid fallback while live API use is blocked throws the original error", async () => {
    const { f } = hosts({ "192.168.1.50:1234": "down" });
    const build = vi.fn(() => { throw new Error("paid fallback must not run"); });
    const k = kinds({ heavy: paid });
    await expect(runKind("light", { user: "go" }, deps(k, f, { blockPaid: true, buildOrchestratorImpl: build as any }))).rejects.toMatchObject({ code: "TARGET_UNREACHABLE", message: expect.stringContaining("Light jobs") });
    expect(build).not.toHaveBeenCalled();
  });

  it("a cli fallback for a caller that isn't self throws the original error", async () => {
    const { f } = hosts({ "192.168.1.50:1234": "down" });
    const k = kinds({ heavy: cli() });
    await expect(runKind("light", { user: "go" }, deps(k, f, { selfMode: false }))).rejects.toMatchObject({ code: "TARGET_UNREACHABLE", message: expect.stringContaining("Light jobs") });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("a fallback that fails for another reason gives its own error", async () => {
    quiet();
    const k = kinds({ heavy: cli() });
    const { f } = hosts({ "192.168.1.50:1234": "down" });
    runCli.mockImplementationOnce(async () => "not json at all");
    await expect(runKind("light", { user: "go", jsonSchema: { type: "object" } }, deps(k, f))).rejects.toMatchObject({ code: "PROVIDER_ERROR", message: expect.stringContaining("Heavy job") });
  });

  it("the fallback's own requiresPath and fallback apply in turn", async () => {
    const log = quiet();
    const { f } = hosts({ "192.168.1.50:1234": "down" });
    const k: KindsConfig = {
      light: oc(GPU, "gpu-model", { fallback: "heavy" }),
      heavy: oc(LOCAL, "local-model", { requiresPath: join(dir, "missing-models"), fallback: "local-cli" }),
      "local-cli": cli(),
    };
    const r = await runKind("light", { user: "go" }, deps(k, f));
    expect(r.fallbackKind).toBe("local-cli");
    expect(log).toHaveBeenCalledWith("[kind] heavy -> local-cli (TARGET_UNAVAILABLE)");
  });
});

describe("falls back only when the request never reached the target", () => {
  const k = (): KindsConfig => ({ light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: oc(LOCAL, "local-model") });
  const collect = async (gen: AsyncGenerator<{ type: string }>) => { const out: any[] = []; for await (const e of gen) out.push(e); return out; };

  it("ECONNREFUSED falls back", async () => {
    quiet();
    const { f, calls } = perHost(() => { throw refused(); });
    expect(await runKind("light", { user: "go" }, deps(k(), f))).toMatchObject({ fallbackOccurred: true, fallbackKind: "heavy" });
    expect(calls).toEqual(["192.168.1.50:1234", "127.0.0.1:11434"]);
  });

  it("ECONNRESET before headers does not fall back: the request may have been sent", async () => {
    const { f, calls } = perHost(() => { throw reset(); });
    await expect(runKind("light", { user: "go" }, deps(k(), f))).rejects.toMatchObject({ code: "PROVIDER_ERROR", message: expect.stringContaining("Light job") });
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });

  it("a 200 with a truncated body does not fall back", async () => {
    const { f, calls } = perHost(() => cutOff(['{"choices":[']));
    await expect(runKind("light", { user: "go" }, deps(k(), f))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });

  it("a stream that answered 200 with reasoning-only frames and then dropped does not fall back", async () => {
    const { f, calls } = perHost(() => cutOff([frame({ reasoning_content: "thinking" })]), () => sse("from local"));
    await expect(collect(streamKind("light", { user: "go" }, deps(k(), f)))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });

  it("a stream error after the first event does not fall back", async () => {
    const { f, calls } = perHost(() => cutOff([frame({ content: "hi" })]), () => sse("from local"));
    const seen: string[] = [];
    const run = async () => { for await (const e of streamKind("light", { user: "go" }, deps(k(), f))) seen.push(e.type); };
    await expect(run()).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(seen.slice(0, 2)).toEqual(["response.start", "content.delta"]);
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });
});

describe("one deadline across the chain", () => {
  const k = (): KindsConfig => ({ light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: oc(LOCAL, "local-model") });
  const collect = async (gen: AsyncGenerator<{ type: string }>) => { const out: any[] = []; for await (const e of gen) out.push(e); return out; };
  /** Refuses the connection after `ms`, ignoring the abort, as a slow connect attempt that fails late would. */
  const lateRefusal = (ms: number) => () => new Promise<Response>((_res, rej) => setTimeout(() => rej(refused()), ms));
  const waitForAbort = (init: RequestInit) =>
    new Promise<Response>((_res, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));

  it("a fallback gets only the time left of the request's timeoutMs", async () => {
    quiet();
    const calls: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push(new URL(url).host);
      return new URL(url).host === "192.168.1.50:1234" ? lateRefusal(300)() : waitForAbort(init);
    }) as unknown as typeof fetch;
    const started = Date.now();
    await expect(runKind("light", { user: "go", timeoutMs: 600 }, deps(k(), f))).rejects.toMatchObject({ code: "TARGET_TIMEOUT", message: expect.stringContaining("Heavy job") });
    expect(Date.now() - started).toBeLessThan(900);
    expect(calls).toEqual(["192.168.1.50:1234", "127.0.0.1:11434"]);
  });

  it("no time left for the fallback throws the last error without calling it", async () => {
    quiet();
    const { f, calls } = perHost(lateRefusal(400));
    await expect(runKind("light", { user: "go", timeoutMs: 300 }, deps(k(), f))).rejects.toMatchObject({ code: "TARGET_UNREACHABLE", message: expect.stringContaining("Light jobs") });
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });

  it("streams: no time left for the fallback throws the last error without calling it", async () => {
    quiet();
    const { f, calls } = perHost(lateRefusal(400), () => sse("from local"));
    await expect(collect(streamKind("light", { user: "go", timeoutMs: 300 }, deps(k(), f)))).rejects.toMatchObject({ code: "TARGET_UNREACHABLE" });
    expect(calls).toEqual(["192.168.1.50:1234"]);
  });

  it("without a request timeoutMs each hop uses its own", async () => {
    quiet();
    const { f } = perHost(lateRefusal(300));
    const r = await runKind("light", { user: "go" }, deps({ light: oc(GPU, "gpu-model", { fallback: "heavy", timeoutMs: 200 }), heavy: oc(LOCAL, "local-model", { timeoutMs: 200 }) }, f));
    expect(r).toMatchObject({ fallbackOccurred: true, fallbackKind: "heavy" });
  });
});

describe("streamKind fallback", () => {
  const collect = async (gen: AsyncGenerator<{ type: string }>) => { const out: any[] = []; for await (const e of gen) out.push(e); return out; };

  it("falls back before the first event", async () => {
    const log = quiet();
    const { f, calls } = hosts({ "192.168.1.50:1234": "down", "127.0.0.1:11434": "stream" });
    const k: KindsConfig = { light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: oc(LOCAL, "local-model") };
    const events = await collect(streamKind("light", { user: "go" }, deps(k, f)));
    expect(calls).toEqual([`${GPU}/chat/completions`, `${LOCAL}/chat/completions`]);
    expect(events[0]).toMatchObject({ type: "response.start", modelRef: "local-model" });
    expect(events.find((e) => e.type === "content.delta")).toMatchObject({ text: "from 127.0.0.1:11434" });
    expect(log).toHaveBeenCalledWith("[kind] light -> heavy (TARGET_UNREACHABLE)");
  });

  it("a cli fallback gives its own STREAM_UNSUPPORTED for self, the original error otherwise", async () => {
    quiet();
    const { f } = hosts({ "192.168.1.50:1234": "down" });
    const k: KindsConfig = { light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: cli() };
    await expect(collect(streamKind("light", { user: "go" }, deps(k, f)))).rejects.toMatchObject({ code: "STREAM_UNSUPPORTED" });
    await expect(collect(streamKind("light", { user: "go" }, deps(k, f, { selfMode: false })))).rejects.toMatchObject({ code: "TARGET_UNREACHABLE" });
  });
});

describe("POST /v1/complete passes blockPaid to the fallback", () => {
  it("blockPaid on the route keeps a paid fallback from running", async () => {
    const f = vi.fn(async () => { throw refused(); }) as unknown as typeof fetch;
    // No gemini key: had the paid fallback run, the answer would be 503 PROVIDER_NOT_CONFIGURED, not the original 502.
    const k: KindsConfig = { light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: paid };
    const app = express();
    app.use(express.json());
    app.use("/v1/complete", makeServiceAuth([{ key: "k".repeat(32) }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, kinds: k, fetchImpl: f, blockPaid: true }));
    const r = await (await serve(app)).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "light" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_UNREACHABLE");
  });
});

describe("POST /v1/stream passes blockPaid to the fallback", () => {
  it("blockPaid on the route keeps a paid fallback from running", async () => {
    const f = vi.fn(async () => { throw refused(); }) as unknown as typeof fetch;
    const build = vi.fn(() => { throw new Error("paid fallback must not run"); });
    const k: KindsConfig = { light: oc(GPU, "gpu-model", { fallback: "heavy" }), heavy: paid };
    const app = express();
    app.use(express.json());
    app.use("/v1/stream", makeServiceAuth([{ key: "k".repeat(32) }], { allowSelf: true }));
    app.post("/v1/stream", makeStreamRoute({ envKeys: { gemini: "env-g" }, defaultTimeoutMs: 5000, kinds: k, fetchImpl: f, blockPaid: true, buildOrchestratorImpl: build as any }));
    const r = await (await serve(app)).post("/v1/stream").set("Authorization", "Bearer self").send({ user: "go", kind: "light" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_UNREACHABLE");
    expect(build).not.toHaveBeenCalled();
  });
});
