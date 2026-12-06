import { describe, it, expect, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { serve } from "./helpers/serve.js";
import { makeUpstreamProbe } from "../lib/upstream.js";
import { makeUpstreamForward, FORWARD_AGENT_OPTIONS } from "../middleware/upstream.js";
import { Agent } from "undici";

const KEY = "k".repeat(40);

/** A fake upstream gateway: /health plus whatever /v1 handlers the test gives it. */
const upstreams = new Set<Server>();
afterEach(async () => {
  const all = [...upstreams];
  upstreams.clear();
  await Promise.all(all.map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});

async function startUpstream(setup: (app: express.Express) => void, health: express.RequestHandler = (_q, r) => { r.json({ ok: true, service: "llm-cairn", version: "0.1.0" }); }) {
  const app = express();
  app.use(express.json());
  app.get("/health", health);
  setup(app);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  upstreams.add(server);
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** The local gateway: JSON body parsing, the forward, then a local route that says it served locally. */
function makeLocal(url: string | undefined, probeOpts: Parameters<typeof makeUpstreamProbe>[1] = {}, forwardOpts: Partial<Parameters<typeof makeUpstreamForward>[0]> = {}) {
  const app = express();
  app.use(express.json());
  const probe = url ? makeUpstreamProbe(url, probeOpts) : undefined;
  if (url && probe) app.use("/v1", makeUpstreamForward({ url, probe, ...forwardOpts }));
  app.post("/v1/complete", (req, res) => { res.json({ servedBy: "local", body: req.body }); });
  app.post("/v1/stream", (_req, res) => { res.type("text/event-stream").send("data: local\n\n"); });
  return { app, probe };
}

describe("upstream with local fallback", () => {
  it("forwards /v1/complete to a healthy upstream and returns its answer unchanged", async () => {
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (req, res) => { res.status(200).json({ servedBy: "upstream", got: req.body, query: req.query }); });
    });
    const { app } = makeLocal(up.url);
    const r = await (await serve(app)).post("/v1/complete?x=1").set("Authorization", `Bearer ${KEY}`).send({ prompt: "hi", n: 2 });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/application\/json/);
    expect(r.body).toEqual({ servedBy: "upstream", got: { prompt: "hi", n: 2 }, query: { x: "1" } });
  });

  it("passes the caller's Authorization through", async () => {
    let seen: string | undefined;
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (req, res) => { seen = req.header("authorization"); res.json({ ok: true }); });
    });
    const { app } = makeLocal(up.url);
    await (await serve(app)).post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ prompt: "hi" });
    expect(seen).toBe(`Bearer ${KEY}`);
  });

  it("serves locally when the upstream health check fails", async () => {
    const hit = vi.fn();
    const up = await startUpstream((app) => { app.post("/v1/complete", (_q, r) => { hit(); r.json({}); }); }, (_q, r) => { r.status(500).json({ ok: false }); });
    const { app } = makeLocal(up.url);
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body.servedBy).toBe("local");
    expect(hit).not.toHaveBeenCalled();
  });

  it("serves locally when /health answers but is not llm-cairn", async () => {
    const up = await startUpstream(() => {}, (_q, r) => { r.json({ ok: true, service: "something-else" }); });
    const { app } = makeLocal(up.url);
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body.servedBy).toBe("local");
  });

  it("serves locally when the upstream health check times out (2 s, use a short timeout in the test)", async () => {
    const up = await startUpstream(() => {}, (_q, r) => { setTimeout(() => r.json({ ok: true, service: "llm-cairn" }), 500); });
    const { app } = makeLocal(up.url, { timeoutMs: 50 });
    const started = Date.now();
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body.servedBy).toBe("local");
    expect(Date.now() - started).toBeLessThan(450);
  });

  it("an upstream 503 ENGINE_BUSY is returned, not served locally", async () => {
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (_q, r) => { r.status(503).json({ error: "busy", code: "ENGINE_BUSY" }); });
    });
    const { app } = makeLocal(up.url);
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "busy", code: "ENGINE_BUSY" });
  });

  it("streams an SSE answer from the upstream", async () => {
    const up = await startUpstream((app) => {
      app.post("/v1/stream", (_q, res) => {
        res.status(200).setHeader("Content-Type", "text/event-stream");
        res.flushHeaders();
        res.write("data: one\n\n");
        setTimeout(() => { res.write("data: two\n\n"); res.end(); }, 30);
      });
    });
    const { app } = makeLocal(up.url);
    const local = createServer(app);
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
    upstreams.add(local);
    const res = await fetch(`http://127.0.0.1:${(local.address() as AddressInfo).port}/v1/stream`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "hi" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe("data: one\n\n"); // arrives before the upstream has finished
    let rest = "";
    for (;;) { const { done, value } = await reader.read(); if (done) break; rest += new TextDecoder().decode(value); }
    expect(rest).toBe("data: two\n\n");
  });

  it("the caller leaving aborts the upstream request", async () => {
    let upstreamClosed: () => void;
    const closed = new Promise<void>((r) => { upstreamClosed = r; });
    const up = await startUpstream((app) => {
      app.post("/v1/stream", (_q, res) => {
        res.status(200).setHeader("Content-Type", "text/event-stream");
        res.flushHeaders();
        res.write("data: one\n\n");
        res.on("close", () => upstreamClosed());
      });
    });
    const { app } = makeLocal(up.url);
    const local = createServer(app);
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
    upstreams.add(local);
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${(local.address() as AddressInfo).port}/v1/stream`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: ac.signal,
    });
    await res.body!.getReader().read();
    ac.abort();
    await expect(closed).resolves.toBeUndefined();
  });

  it("a connection failure before any answer falls back locally and marks the upstream down", async () => {
    let healthCalls = 0;
    const healthy: express.RequestHandler = (_q, r) => { healthCalls++; r.json({ ok: true, service: "llm-cairn" }); };
    // The upstream is healthy but drops every /v1 connection without answering.
    const up = await startUpstream((app) => { app.post("/v1/complete", (req) => { req.socket.destroy(); }); }, healthy);
    const { app } = makeLocal(up.url, { cacheMs: 60_000 });
    const client = await serve(app);
    const r1 = await client.post("/v1/complete").send({ prompt: "hi" });
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ servedBy: "local", body: { prompt: "hi" } });
    const callsAfterFirst = healthCalls;
    const r2 = await client.post("/v1/complete").send({ prompt: "again" });
    expect(r2.body.servedBy).toBe("local");
    expect(healthCalls).toBe(callsAfterFirst); // marked down for the cache period: no new probe, no new forward
  });

  it("caches the health result for cacheMs", async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response(JSON.stringify({ ok: true, service: "llm-cairn" }), { status: 200 }); }) as typeof fetch;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const probe = makeUpstreamProbe("http://upstream.invalid", { cacheMs: 1000, fetchImpl });
      expect(await probe()).toBe(true);
      expect(await probe()).toBe(true);
      expect(calls).toBe(1);
      vi.setSystemTime(Date.now() + 1001);
      expect(await probe()).toBe(true);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("probes GET <url>/health", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(u)}`);
      return new Response(JSON.stringify({ ok: true, service: "llm-cairn" }), { status: 200 });
    }) as typeof fetch;
    await makeUpstreamProbe("http://upstream.invalid:3000/", { fetchImpl })();
    expect(urls).toEqual(["GET http://upstream.invalid:3000/health"]);
  });

  it("unset LLM_CAIRN_UPSTREAM_URL changes nothing", async () => {
    const { app, probe } = makeLocal(undefined);
    expect(probe).toBeUndefined();
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body).toEqual({ servedBy: "local", body: { prompt: "hi" } });
  });

  it("forwards with no headers or body timeout of its own (a long answer is never cut at undici's 300 s default)", () => {
    expect(FORWARD_AGENT_OPTIONS).toEqual({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it("an upstream that answers slowly is waited for, not served locally", async () => {
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (_q, r) => { setTimeout(() => r.json({ servedBy: "upstream" }), 300); });
    });
    const { app } = makeLocal(up.url);
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body).toEqual({ servedBy: "upstream" });
  });

  it("a failure after the upstream took the request (headers timeout) is answered 502, not served locally, and the upstream stays up", async () => {
    let hits = 0;
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (req, r) => { hits++; if (req.body.prompt === "slow") setTimeout(() => { if (!r.writableEnded && !r.destroyed) r.json({ servedBy: "upstream" }); }, 1500); else r.json({ servedBy: "upstream" }); });
    });
    const { app } = makeLocal(up.url, { cacheMs: 60_000 }, { dispatcher: new Agent({ headersTimeout: 200 }) });
    const client = await serve(app);
    const r = await client.post("/v1/complete").send({ prompt: "slow" });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("UPSTREAM_ERROR");
    expect(r.body.servedBy).toBeUndefined();
    const again = await client.post("/v1/complete").send({ prompt: "fast" });
    expect(again.body).toEqual({ servedBy: "upstream" });
    expect(hits).toBe(2);
  });

  it("a refused connection falls back locally", async () => {
    // Healthy probe, but nothing listens where the forward goes (a port that was free a moment ago).
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const probe = Object.assign(async () => true, { markDown: vi.fn() });
    const app = express();
    app.use(express.json());
    app.use("/v1", makeUpstreamForward({ url: `http://127.0.0.1:${port}`, probe }));
    app.post("/v1/complete", (_q, r) => { r.json({ servedBy: "local" }); });
    const r = await (await serve(app)).post("/v1/complete").send({ prompt: "hi" });
    expect(r.body).toEqual({ servedBy: "local" });
    expect(probe.markDown).toHaveBeenCalled();
  });

  it("marks a forwarded request, and serves a request that is already marked locally (no loops)", async () => {
    let seen: string | undefined;
    const up = await startUpstream((app) => {
      app.post("/v1/complete", (req, r) => { seen = req.header("x-llm-cairn-forwarded"); r.json({ servedBy: "upstream" }); });
    });
    const { app } = makeLocal(up.url);
    const client = await serve(app);
    expect((await client.post("/v1/complete").send({ prompt: "hi" })).body).toEqual({ servedBy: "upstream" });
    expect(seen).toBe("1");
    seen = undefined;
    const marked = await client.post("/v1/complete").set("x-llm-cairn-forwarded", "1").send({ prompt: "hi" });
    expect(marked.body.servedBy).toBe("local");
    expect(seen).toBeUndefined();
  });

  it("an upstream URL that points at this gateway itself serves once, locally", async () => {
    let localHits = 0;
    const app = express();
    app.use(express.json());
    app.get("/health", (_q, r) => { r.json({ ok: true, service: "llm-cairn" }); });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    upstreams.add(server);
    const self = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let arrivals = 0;
    app.use("/v1", (_q, _r, next) => { arrivals++; next(); });
    app.use("/v1", makeUpstreamForward({ url: self, probe: makeUpstreamProbe(self) }));
    app.post("/v1/complete", (_q, r) => { localHits++; r.json({ servedBy: "local" }); });
    const res = await fetch(`${self}/v1/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await res.json()).toEqual({ servedBy: "local" });
    expect(localHits).toBe(1);
    expect(arrivals).toBe(2); // the caller's request, and the one forward to itself, which is served here
  });
});
