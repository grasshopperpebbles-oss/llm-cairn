import { EventEmitter } from "node:events";
import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Response } from "express";
import { serve } from "./helpers/serve.js";
import { writeSseEvent } from "../lib/sse.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeStreamRoute } from "../routes/stream.js";

const TEST_KEY = "Y".repeat(40);

function parseSse(body: string) {
  const events: { event: string; data: unknown }[] = [];
  for (const block of body.split("\n\n").filter(Boolean)) {
    const lines = block.split("\n");
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "";
    const dataLine = lines.find((line) => line.startsWith("data:"))?.slice(5).trim() ?? "{}";
    events.push({ event, data: JSON.parse(dataLine) });
  }
  return events;
}

describe("writeSseEvent", () => {
  it("writes one named JSON SSE frame", async () => {
    const writes: string[] = [];
    const res = {
      write(frame: string) {
        writes.push(frame);
        return true;
      },
    } as unknown as Response;

    await writeSseEvent(res, "content.delta", { sequence: 1, text: "hello" });

    expect(writes).toEqual([
      'event: content.delta\ndata: {"sequence":1,"text":"hello"}\n\n',
    ]);
  });

  it("waits for drain when the response applies backpressure", async () => {
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      write() {
        return false;
      },
    }) as unknown as Response;
    let settled = false;

    const writing = writeSseEvent(res, "usage", { outputTokens: 2 }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    emitter.emit("drain");
    await writing;
    expect(settled).toBe(true);
  });

  it("settles when the client closes instead of waiting forever for drain", async () => {
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      destroyed: false,
      writableEnded: false,
      write() {
        return false;
      },
    }) as unknown as Response;

    const writing = writeSseEvent(res, "content.delta", { text: "x" });
    await Promise.resolve();
    Object.assign(res, { destroyed: true });
    emitter.emit("close");

    await expect(
      Promise.race([
        writing,
        new Promise((_, reject) => setTimeout(() => reject(new Error("hung")), 500)),
      ])
    ).resolves.toBe(false);
  });
});

describe("POST /v1/stream", () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use("/v1/stream", makeServiceAuth([{ key: TEST_KEY }]));
    app.post("/v1/stream", makeStreamRoute({ envKeys: {}, defaultTimeoutMs: 5000, blockPaid: false }));
  });

  it("requires auth", async () => {
    const response = await (await serve(app)).post("/v1/stream").send({ user: "hi", mode: "mock" });

    expect(response.status).toBe(401);
  });

  it("returns JSON for an invalid request before opening SSE", async () => {
    const response = await (await serve(app))
      .post("/v1/stream")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ mode: "mock" });

    expect(response.status).toBe(400);
    expect(response.headers["content-type"]).toMatch(/json/);
    expect(response.body.code).toBe("INVALID_REQUEST");
  });

  it("503 when kind is sent and kinds are not configured", async () => {
    const response = await (await serve(app))
      .post("/v1/stream")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "hi", kind: "light" });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it("kind \"constructor\" on the stream route is 503 KINDS_NOT_CONFIGURED", async () => {
    const kindApp = express();
    kindApp.use(express.json());
    kindApp.use("/v1/stream", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    kindApp.post("/v1/stream", makeStreamRoute({
      envKeys: {},
      defaultTimeoutMs: 5000,
      blockPaid: false,
      kinds: {
        light: { type: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", model: "gemma", timeoutMs: 5000 },
        heavy: { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 },
      },
    }));
    const response = await (await serve(kindApp))
      .post("/v1/stream")
      .set("Authorization", "Bearer self")
      .send({ user: "hi", kind: "constructor" });
    expect(response.status).toBe(503);
    expect(response.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it("streams a light openai-compatible kind as SSE", async () => {
    const enc = new TextEncoder();
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`;
    const fetchImpl = (async () => new Response(enc.encode(sse), { status: 200 })) as unknown as typeof fetch;
    const kindApp = express();
    kindApp.use(express.json());
    kindApp.use("/v1/stream", makeServiceAuth([{ key: TEST_KEY }]));
    kindApp.post("/v1/stream", makeStreamRoute({
      envKeys: {},
      defaultTimeoutMs: 5000,
      blockPaid: false,
      fetchImpl,
      kinds: {
        light: { type: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", model: "gemma", timeoutMs: 5000 },
        heavy: { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 },
      },
    }));
    const response = await (await serve(kindApp))
      .post("/v1/stream")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "hi", kind: "light" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/text\/event-stream/);
    const events = parseSse(response.text);
    expect(events[0]?.event).toBe("response.start");
    expect(events.some((event) => event.event === "content.delta")).toBe(true);
    expect(events.at(-1)?.event).toBe("response.completed");
  });

  it("422 when a kind's target cannot stream", async () => {
    const kindApp = express();
    kindApp.use(express.json());
    kindApp.use("/v1/stream", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    kindApp.post("/v1/stream", makeStreamRoute({
      envKeys: {},
      defaultTimeoutMs: 5000,
      blockPaid: false,
      kinds: {
        light: { type: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", model: "gemma", timeoutMs: 5000 },
        heavy: { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 },
      },
    }));
    const response = await (await serve(kindApp))
      .post("/v1/stream")
      .set("Authorization", "Bearer self")
      .send({ user: "hi", kind: "heavy" });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe("STREAM_UNSUPPORTED");
  });

  it("refuses self without a kind or mock on the stream route, with no provider call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const selfApp = express();
      selfApp.use(express.json());
      selfApp.use("/v1/stream", makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
      selfApp.post("/v1/stream", makeStreamRoute({ envKeys: { openai: "sk-test-not-real" }, defaultTimeoutMs: 5000, blockPaid: false }));
      const server = await serve(selfApp);
      for (const body of [{ user: "hi" }, { user: "hi", mode: "openai_only" }]) {
        const response = await server.post("/v1/stream").set("Authorization", "Bearer self").send(body);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe("INVALID_REQUEST");
        expect(response.body.error).toMatch(/kind/);
        expect(response.body.error).toMatch(/mock/);
      }
      const ok = await server.post("/v1/stream").set("Authorization", "Bearer self").send({ user: "hi", mode: "mock" });
      expect(ok.status).toBe(200);
      const providerCalls = fetchSpy.mock.calls.filter(([url]) => /openai|anthropic|googleapis|x\.ai/.test(String(url)));
      expect(providerCalls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("streams mock SSE events", async () => {
    const response = await (await serve(app))
      .post("/v1/stream")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "hello stream", mode: "mock" });

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/text\/event-stream/);
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers.connection).toBe("keep-alive");

    const events = parseSse(response.text);
    expect(events[0]?.event).toBe("response.start");
    expect(events.some((event) => event.event === "content.delta")).toBe(true);
    expect(events.at(-1)?.event).toBe("response.completed");
  });

  it("returns JSON when the selected provider is not configured", async () => {
    const response = await (await serve(app))
      .post("/v1/stream")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ user: "hi", mode: "openai_only" });

    expect(response.status).toBe(503);
    expect(response.headers["content-type"]).toMatch(/json/);
    expect(response.body.code).toBe("PROVIDER_NOT_CONFIGURED");
  });
});
