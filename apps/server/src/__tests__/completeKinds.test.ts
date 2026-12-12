import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeCompleteRoute } from "../routes/complete.js";
import { CliNotFoundError, CliTimeoutError, type RunCli } from "../lib/cli/adapter.js";
import type { KindsConfig, CliTarget } from "../lib/kinds/config.js";
import { runKind } from "../lib/kinds/runKind.js";
import { makeCliSlots } from "../lib/cli/cliSlots.js";

const KEY = "k".repeat(32);

const cli = (over: Partial<CliTarget> = {}): CliTarget => ({ type: "cli", cli: "claude", model: "claude-sonnet-5-5", timeoutMs: 240000, maxConcurrency: 2, ...over });
const streamOut = (result: string) => [JSON.stringify({ type: "system" }), JSON.stringify({ type: "result", result, usage: { input_tokens: 4, output_tokens: 2 } })].join("\n");

interface Call { command: string; args: string[]; stdin: string; timeoutMs: number }

function appWith(kinds: KindsConfig, run: RunCli | ((calls: Call[]) => RunCli), calls: Call[] = []) {
  const runCli: RunCli = async (command, args, stdin, timeoutMs) => {
    calls.push({ command, args, stdin, timeoutMs });
    return (typeof run === "function" && run.length === 1 ? (run as (c: Call[]) => RunCli)(calls) : (run as RunCli))(command, args, stdin, timeoutMs);
  };
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }));
  app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, kinds, runCli, runClaude: async () => { throw new Error("test app must not reach the real claude"); } }));
  return app;
}
const ok = (text = "done"): RunCli => async () => streamOut(text);
const self = async (app: express.Express, body: object) => (await serve(app)).post("/v1/complete").set("Authorization", "Bearer self").send(body);

describe("POST /v1/complete with a kind (CLI targets)", () => {
  const kinds: KindsConfig = { light: cli({ cli: "claude" }), heavy: cli() };

  it("self + heavy runs the configured CLI with the target model", async () => {
    const calls: Call[] = [];
    const r = await self(appWith(kinds, ok("hello"), calls), { user: "go", kind: "heavy" });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("claude");
    expect(calls[0].args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5"]));
    expect(r.body).toMatchObject({ text: "hello", providerUsed: "self", kind: "heavy", attemptCount: 1, fallbackOccurred: false });
  });

  it("uses the target path when configured", async () => {
    const calls: Call[] = [];
    await self(appWith({ ...kinds, heavy: cli({ path: "/opt/bin/claude" }) }, ok(), calls), { user: "go", kind: "heavy" });
    expect(calls[0].command).toBe("/opt/bin/claude");
  });

  it("real key + cli target is 403 SELF_ONLY_TARGET and the runner is never called", async () => {
    const calls: Call[] = [];
    const r = await (await serve(appWith(kinds, ok(), calls))).post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ user: "go", kind: "heavy" });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("SELF_ONLY_TARGET");
    expect(calls).toHaveLength(0);
  });

  it("request timeoutMs wins over the target's; the target's is used when none is sent", async () => {
    const calls: Call[] = [];
    const app = appWith(kinds, ok(), calls);
    await self(app, { user: "go", kind: "heavy", timeoutMs: 120000 });
    await self(app, { user: "go", kind: "heavy" });
    expect(calls[0].timeoutMs).toBeGreaterThan(119000);
    expect(calls[0].timeoutMs).toBeLessThanOrEqual(120000);
    expect(calls[1].timeoutMs).toBeGreaterThan(239000);
    expect(calls[1].timeoutMs).toBeLessThanOrEqual(240000);
  });

  it("CLI timeout is 504 TARGET_TIMEOUT", async () => {
    const r = await self(appWith(kinds, async () => { throw new CliTimeoutError("claude", 240000); }), { user: "go", kind: "heavy" });
    expect(r.status).toBe(504);
    expect(r.body).toEqual({ error: "Heavy job timed out after 240 s on the claude CLI.", code: "TARGET_TIMEOUT" });
  });

  it("CLI missing is 502 TARGET_UNREACHABLE", async () => {
    const r = await self(appWith(kinds, async () => { throw new CliNotFoundError("claude"); }), { user: "go", kind: "heavy" });
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: "Heavy jobs go to the claude CLI, which is not installed or not on PATH.", code: "TARGET_UNREACHABLE" });
  });

  it("CLI reporting an error is 502 PROVIDER_ERROR with the CLI's text", async () => {
    const r = await self(appWith(kinds, async () => JSON.stringify({ type: "result", is_error: true, result: "Not logged in" })), { user: "go", kind: "heavy" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("PROVIDER_ERROR");
    expect(r.body.error).toContain("Not logged in");
  });

  it("answers 503 ENGINE_ACCOUNT_UNAVAILABLE with details.reason", async () => {
    const r = await self(appWith(kinds, async () => JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached|1765000000" })), { user: "go", kind: "heavy" });
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: "ENGINE_ACCOUNT_UNAVAILABLE", details: { reason: "usage_limit" } });
  });

  it("a queued call that misses its deadline is 504 and never spawns the CLI", async () => {
    const calls: Call[] = [];
    const k: KindsConfig = { ...kinds, heavy: cli({ maxConcurrency: 1 }) };
    const app = appWith(k, () => new Promise<string>((res) => setTimeout(() => res(streamOut("slow")), 400)), calls);
    const [a, b] = await Promise.all([
      self(app, { user: "one", kind: "heavy", timeoutMs: 1000 }),
      (async () => { await new Promise((r) => setTimeout(r, 20)); return self(app, { user: "two", kind: "heavy", timeoutMs: 1000 }); })(),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // Now a real miss: first holds the slot longer than the second's deadline.
    const calls2: Call[] = [];
    const app2 = appWith({ ...kinds, heavy: cli({ maxConcurrency: 1, timeoutMs: 1000 }) }, () => new Promise<string>((res) => setTimeout(() => res(streamOut("slow")), 1500)), calls2);
    const [, late] = await Promise.all([
      self(app2, { user: "one", kind: "heavy", timeoutMs: 5000 }),
      (async () => { await new Promise((r) => setTimeout(r, 20)); return self(app2, { user: "two", kind: "heavy", timeoutMs: 1000 }); })(),
    ]);
    expect(late.status).toBe(504);
    expect(late.body.code).toBe("TARGET_TIMEOUT");
    expect(calls2).toHaveLength(1);
  });

  it("JSON: strips a fence; unparseable is 502 BAD_JSON", async () => {
    const good = await self(appWith(kinds, async () => streamOut('```json\n{"a":1}\n```')), { user: "go", kind: "heavy", jsonSchema: { type: "object" } });
    expect(good.status).toBe(200);
    expect(good.body.text).toBe('{"a":1}');
    const bad = await self(appWith(kinds, ok("not json")), { user: "go", kind: "heavy", jsonSchema: { type: "object" } });
    expect(bad.status).toBe(502);
    expect(bad.body.code).toBe("BAD_JSON");
  });

  const img = [{ role: "user", content: [{ type: "image", mediaType: "image/png", data: "AAAA" }, { type: "text", text: "see" }] }];

  it("images on a CLI without image support is 400 IMAGES_UNSUPPORTED naming cursor-agent", async () => {
    const calls: Call[] = [];
    const k: KindsConfig = { ...kinds, heavy: cli({ cli: "cursor-agent" }) };
    const r = await self(appWith(k, ok(), calls), { messages: img, kind: "heavy" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("IMAGES_UNSUPPORTED");
    expect(r.body.error).toContain("cursor-agent");
    expect(calls).toHaveLength(0);
  });

  it("images on claude pass through", async () => {
    const calls: Call[] = [];
    const r = await self(appWith(kinds, ok(), calls), { messages: img, kind: "heavy" });
    expect(r.status).toBe(200);
    expect(calls[0].stdin).toContain('"type":"image"');
  });

  it("cursor-agent prompt over 100000 chars is 400 PROMPT_TOO_LARGE_FOR_TARGET", async () => {
    const calls: Call[] = [];
    const k: KindsConfig = { ...kinds, heavy: cli({ cli: "cursor-agent" }) };
    const r = await self(appWith(k, ok(), calls), { user: "x".repeat(100001), kind: "heavy" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("PROMPT_TOO_LARGE_FOR_TARGET");
    expect(r.body.error).toContain("cursor-agent");
    expect(calls).toHaveLength(0);
  });

  it("self without kind still goes to the claude CLI unchanged", async () => {
    const seen: string[][] = [];
    const app = express();
    app.use(express.json());
    app.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, kinds, runClaude: async (args) => { seen.push(args); return streamOut("plain"); }, runCli: async () => { throw new Error("no CLI expected"); } }));
    const r = await self(app, { user: "go" });
    expect(r.status).toBe(200);
    expect(r.body.text).toBe("plain");
    expect(r.body.kind).toBeUndefined();
    expect(seen).toHaveLength(1);
  });
});

describe("queue wait counts toward the kind timeout", () => {
  afterEach(() => vi.useRealTimers());

  it("a call that waited N ms for a slot gets about timeoutMs - N", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const kinds: KindsConfig = { light: cli(), heavy: cli({ maxConcurrency: 1 }) };
    const seen: number[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const runCli: RunCli = async (_c, _a, _s, timeoutMs) => {
      seen.push(timeoutMs);
      if (seen.length === 1) await gate;
      return streamOut("ok");
    };
    const deps = { kinds, selfMode: true, blockPaid: false, runCli, envKeys: {}, defaultTimeoutMs: 5000 };
    const first = runKind("heavy", { user: "one", timeoutMs: 60000 }, deps);
    const second = runKind("heavy", { user: "two", timeoutMs: 60000 }, deps);
    await Promise.resolve();
    vi.setSystemTime(1_000_000 + 10000);
    open();
    await Promise.all([first, second]);
    expect(seen[0]).toBe(60000);
    expect(seen[1]).toBeGreaterThanOrEqual(49000);
    expect(seen[1]).toBeLessThanOrEqual(50000);
  });
});

describe("shared CLI limit", () => {
  it("a cli kind and a self request share the same limit", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const runCli: RunCli = async () => { await held; return streamOut("done"); };
    const runClaude = async (): Promise<string> => { throw new Error("must not start: the slot is taken"); };
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, kinds: { heavy: cli() }, runCli, runClaude, cliSlots: makeCliSlots(1, 20) }));
    const agent = await serve(app);
    const first = agent.post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "heavy" }).then((r) => r);
    await new Promise((r) => setTimeout(r, 30));
    const plain = await agent.post("/v1/complete").set("Authorization", "Bearer self").send({ mode: "claude_only", user: "hi" });
    expect(plain.status).toBe(503);
    expect(plain.body.code).toBe("ENGINE_BUSY");
    const kind = await agent.post("/v1/complete").set("Authorization", "Bearer self").send({ user: "go", kind: "heavy" });
    expect(kind.status).toBe(503);
    expect(kind.body.code).toBe("ENGINE_BUSY");
    release();
    expect((await first).status).toBe(200);
  });
});
