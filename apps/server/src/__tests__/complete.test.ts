import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeCompleteRoute } from "../routes/complete.js";
import { makeCliSlots } from "../lib/cli/cliSlots.js";
import type { KeyBundle } from "../lib/buildOrchestrator.js";

const TEST_KEY = "X".repeat(40);

function makeTestApp(deps: { envKeys?: KeyBundle; defaultTimeoutMs?: number } = {}) {
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }]));
  app.post(
    "/v1/complete",
    makeCompleteRoute({
      envKeys: deps.envKeys ?? {},
      defaultTimeoutMs: deps.defaultTimeoutMs ?? 5000,
      blockPaid: false,
    })
  );
  return app;
}

describe("POST /v1/complete", () => {
  let app: express.Express;
  beforeEach(() => {
    app = makeTestApp();
  });

  it("200 happy path with mode=mock", async () => {
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hello", mode: "mock" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      providerUsed: "mock",
      attemptCount: 1,
      fallbackOccurred: false,
    });
    expect(typeof r.body.text).toBe("string");
  });

  it("400 invalid request body — missing user", async () => {
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ mode: "mock" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_REQUEST");
  });

  it("400 invalid mode value", async () => {
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "garbage" });
    expect(r.status).toBe(400);
  });

  it("401 missing auth", async () => {
    const r = await (await serve(app)).post("/v1/complete").send({ user: "Hi", mode: "mock" });
    expect(r.status).toBe(401);
  });

  it("503 when claude_only and Anthropic not configured", async () => {
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "claude_only" });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("PROVIDER_NOT_CONFIGURED");
  });

  it("503 when openai_only and OpenAI not configured", async () => {
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "openai_only" });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("PROVIDER_NOT_CONFIGURED");
  });

  it("returns valid JSON when jsonSchema is provided (mock mode)", async () => {
    const schema = {
      type: "object",
      required: ["title"],
      properties: { title: { type: "string", minLength: 3 } },
    };
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "anything", mode: "mock", jsonSchema: schema });
    expect(r.status).toBe(200);
    const parsed = JSON.parse(r.body.text);
    expect(typeof parsed.title).toBe("string");
  });
});

describe("POST /v1/complete — Light BYOK", () => {
  it("per-request keys field is accepted without crash (route passes through)", async () => {
    const app = makeTestApp();
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({
        user: "Hi",
        mode: "mock",
        keys: { gemini: "user-supplied-gemini", anthropic: "user-supplied-anthropic" },
      });
    expect(r.status).toBe(200);
  });

  it("per-request keys override env: claude_only without env key returns 503; with mock mode + request keys returns 200", async () => {
    const app = makeTestApp({ envKeys: {} });
    // Without env key and without request key, claude_only should 503
    const r1 = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "claude_only" });
    expect(r1.status).toBe(503);

    // With a request key for anthropic but using mock mode (avoids real LLM call)
    const r2 = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "mock", keys: { anthropic: "test-key", gemini: "test-key" } });
    expect(r2.status).toBe(200);
  });
});

describe("POST /v1/complete — router mode", () => {
  // Pin Ollama to a closed port so the local-chain test fails deterministically at the
  // network layer (connection refused → UPSTREAM_UNREACHABLE), regardless of whether a
  // real Ollama daemon happens to be running on this machine. Without this the test either
  // succeeds (real daemon answers) or crawls (each cold model load times out).
  let prevOllamaBaseUrl: string | undefined;
  beforeAll(() => {
    prevOllamaBaseUrl = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = "http://127.0.0.1:1";
  });
  afterAll(() => {
    if (prevOllamaBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = prevOllamaBaseUrl;
  });

  it("400 on invalid task value", async () => {
    const app = makeTestApp();
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "Hi", mode: "router", task: "nonsense" });
    expect(r.status).toBe(400);
  });

  it("502 ALL_PROVIDERS_FAILED when router picks the local Ollama chain and no server is running", async () => {
    const app = makeTestApp({ envKeys: {} });
    const r = await (await serve(app))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "code this", mode: "router", task: "coding", policy: "local_first" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("ALL_PROVIDERS_FAILED");
    expect(Array.isArray(r.body.details.attempts)).toBe(true);
    expect(r.body.details.attempts.length).toBeGreaterThan(0);
    for (const attempt of r.body.details.attempts) {
      expect(attempt.provider).toBe("ollama");
    }
  });
});

describe("POST /v1/complete — messages", () => {
  const IMG = { type: "image", mediaType: "image/jpeg", data: "AAAA" };
  const post = async (app: express.Express, body: unknown, key = TEST_KEY) =>
    (await serve(app)).post("/v1/complete").set("Authorization", `Bearer ${key}`).send(body as object);

  it("accepts messages instead of user (mock)", async () => {
    const r = await post(makeTestApp(), { mode: "mock", messages: [{ role: "user", content: "Hello" }] });
    expect(r.status).toBe(200);
  });
  it("400 when both user and messages are sent", async () => {
    const r = await post(makeTestApp(), { mode: "mock", user: "a", messages: [{ role: "user", content: "b" }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_REQUEST");
  });
  it("400 when the last message is not the user's", async () => {
    const r = await post(makeTestApp(), {
      mode: "mock",
      messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }],
    });
    expect(r.status).toBe(400);
  });
  it("400 IMAGES_UNSUPPORTED for images outside claude_only", async () => {
    for (const mode of ["mock", "auto", "gemini_only", "openai_only", "router"]) {
      const r = await post(makeTestApp(), { mode, messages: [{ role: "user", content: [IMG, { type: "text", text: "x" }] }] });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("IMAGES_UNSUPPORTED");
    }
  });
  it("lets images through for claude_only (503 here only because no Anthropic key is set)", async () => {
    const r = await post(makeTestApp(), { mode: "claude_only", messages: [{ role: "user", content: [IMG] }] });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("PROVIDER_NOT_CONFIGURED");
  });
  it("an over-long image part is a 400", async () => {
    const r = await post(makeTestApp(), {
      mode: "claude_only",
      messages: [{ role: "user", content: [{ ...IMG, data: "A".repeat(7_000_001) }] }],
    });
    expect([400, 413]).toContain(r.status);
  });
  it("self mode with an image hands the image and the model to the local CLI", async () => {
    const seen: { args?: string[]; input?: string } = {};
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    const runClaude = async (args: string[], input: string) => {
      seen.args = args;
      seen.input = input;
      return JSON.stringify({ type: "result", result: "ducks", modelUsage: { "claude-sonnet-5-5": {} } });
    };
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude }));
    const r = await post(app, { mode: "claude_only", model: "claude-sonnet-5-5", messages: [{ role: "user", content: [IMG, { type: "text", text: "what is this" }] }] }, "self");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ text: "ducks", providerUsed: "self", model: "claude-sonnet-5-5" });
    expect(JSON.parse(seen.input!.trim()).message.content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
    expect(seen.args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5"]));
  });
  it("self request over the limit answers 503 ENGINE_BUSY", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const runClaude = async (): Promise<string> => { await held; return JSON.stringify({ type: "result", result: "ok" }); };
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude, cliSlots: makeCliSlots(1, 20) }));
    const first = post(app, { mode: "claude_only", user: "one" }, "self");
    await new Promise((r) => setTimeout(r, 30));
    const second = await post(app, { mode: "claude_only", user: "two" }, "self");
    expect(second.status).toBe(503);
    expect(second.body).toEqual({ error: "The gateway is busy; try again shortly", code: "ENGINE_BUSY" });
    release();
    expect((await first).status).toBe(200);
  });
  it("a self request's time waiting for a slot comes out of its timeoutMs", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const timeouts: Record<string, number> = {};
    const runClaude = async (_a: string[], input: string, timeoutMs: number): Promise<string> => {
      const user = JSON.parse(input.trim()).message.content.at(-1).text as string;
      timeouts[user] = timeoutMs;
      if (user === "one") await held;
      return JSON.stringify({ type: "result", result: "ok" });
    };
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude, cliSlots: makeCliSlots(1, 60_000) }));
    const first = post(app, { mode: "claude_only", user: "one", timeoutMs: 5000 }, "self");
    await new Promise((r) => setTimeout(r, 30));
    const second = post(app, { mode: "claude_only", user: "two", timeoutMs: 2000 }, "self");
    await new Promise((r) => setTimeout(r, 400));
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(timeouts.one).toBeGreaterThan(4800);
    expect(timeouts.two).toBeGreaterThan(0);
    expect(timeouts.two).toBeLessThanOrEqual(2000 - 350);
  });
  it("kills the CLI when the caller disconnects", async () => {
    const seen: { aborted: boolean; calls: number } = { aborted: false, calls: 0 };
    const runClaude = (_a: string[], input: string, _t: number, signal?: AbortSignal): Promise<string> => {
      seen.calls++;
      if (!input.includes("stuck")) return Promise.resolve(JSON.stringify({ type: "result", result: "ok" }));
      return new Promise((_res, rej) => signal?.addEventListener("abort", () => { seen.aborted = true; rej(new Error("killed")); }));
    };
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude, cliSlots: makeCliSlots(1, 2000) }));
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/complete`;
    const send = (user: string, signal?: AbortSignal) => fetch(url, {
      method: "POST", signal,
      headers: { "content-type": "application/json", authorization: "Bearer self" },
      body: JSON.stringify({ mode: "claude_only", user }),
    });
    try {
      const ac = new AbortController();
      const stuck = send("stuck", ac.signal).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      ac.abort();
      await stuck;
      await vi.waitFor(() => expect(seen.aborted).toBe(true));
      // the slot is free again: a following request runs at once
      const next = await send("next");
      expect(next.status).toBe(200);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it("a request aborted while waiting for a slot never runs", async () => {
    const ran: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const runClaude = async (_a: string[], input: string): Promise<string> => {
      ran.push(input);
      if (input.includes("first")) await held;
      return JSON.stringify({ type: "result", result: "ok" });
    };
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude, cliSlots: makeCliSlots(1, 2000) }));
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/complete`;
    const send = (user: string, signal?: AbortSignal) => fetch(url, {
      method: "POST", signal,
      headers: { "content-type": "application/json", authorization: "Bearer self" },
      body: JSON.stringify({ mode: "claude_only", user }),
    });
    try {
      const first = send("first");
      await new Promise((r) => setTimeout(r, 50));
      const ac = new AbortController();
      const waiting = send("waiting", ac.signal).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      ac.abort();
      await waiting;
      await new Promise((r) => setTimeout(r, 50));
      release();
      expect((await first).status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      expect(ran).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it("answers 503 ENGINE_ACCOUNT_UNAVAILABLE with details.reason", async () => {
    const runClaude = async (): Promise<string> => JSON.stringify({ type: "result", is_error: true, result: "Please run /login" });
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude }));
    const r = await post(app, { mode: "claude_only", user: "hi" }, "self");
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: "ENGINE_ACCOUNT_UNAVAILABLE", details: { reason: "signed_out" } });
  });
  it("self key with mode mock is answered by mock, not the CLI", async () => {
    const app = express();
    app.use(express.json({ limit: "8mb" }));
    app.use("/v1/complete", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    const runClaude = async (): Promise<string> => { throw new Error("CLI must not be spawned"); };
    app.post("/v1/complete", makeCompleteRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false, runClaude }));
    const r = await post(app, { mode: "mock", user: "hi" }, "self");
    expect(r.status).toBe(200);
    expect(r.body.providerUsed).toBe("mock");
  });
  it("images outside claude_only are still 400 IMAGES_UNSUPPORTED", async () => {
    const r = await post(makeTestApp(), { mode: "auto", messages: [{ role: "user", content: [IMG] }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("IMAGES_UNSUPPORTED");
  });

  describe("kind", () => {
    it("400 when kind and mode are both sent", async () => {
      const r = await post(makeTestApp(), { user: "hi", kind: "light", mode: "mock" });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Send either kind or mode, not both");
      expect(r.body.code).toBe("INVALID_REQUEST");
    });
    it("400 when kind comes with model", async () => {
      const r = await post(makeTestApp(), { user: "hi", kind: "light", model: "x" });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("INVALID_REQUEST");
    });
    it("400 when kind comes with keys", async () => {
      const r = await post(makeTestApp(), { user: "hi", kind: "heavy", keys: { openai: "k" } });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("INVALID_REQUEST");
    });
    it("400 when kind comes with task or policy", async () => {
      expect((await post(makeTestApp(), { user: "hi", kind: "light", task: "coding" })).status).toBe(400);
      expect((await post(makeTestApp(), { user: "hi", kind: "light", policy: "cost" })).status).toBe(400);
    });
    it("503 KINDS_NOT_CONFIGURED when no kinds config", async () => {
      const r = await post(makeTestApp(), { user: "hi", kind: "light" });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe("KINDS_NOT_CONFIGURED");
      expect(r.body.error).toBe("Job kinds are not configured on this engine. Set LLM_KINDS_PATH.");
    });
    it("400 invalid kind value", async () => {
      const r = await post(makeTestApp(), { user: "hi", kind: "Not A Kind" });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("INVALID_REQUEST");
    });
  });

  it("accepts timeoutMs 600000, rejects 600001", async () => {
    expect((await post(makeTestApp(), { user: "hi", mode: "mock", timeoutMs: 600000 })).status).toBe(200);
    const r = await post(makeTestApp(), { user: "hi", mode: "mock", timeoutMs: 600001 });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_REQUEST");
  });
});
