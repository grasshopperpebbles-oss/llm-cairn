import { describe, it, expect } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeLiveApiGuard, LIVE_API_BLOCKED_MESSAGE } from "../middleware/liveApiGuard.js";
import { envCompatiblePaidReason } from "../lib/startupLog.js";
import { loadGatewayConfig } from "../config.js";
import type { KindsConfig, KindTarget } from "../lib/kinds/config.js";

const KEY = "k".repeat(32);

function appWith(allowLive: boolean, opts?: { cloudKeysConfigured?: boolean; paidCompatibleReason?: string; kinds?: KindsConfig; judgeKinds?: boolean }) {
  const app = express();
  app.use(express.json());
  app.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }), makeLiveApiGuard(allowLive, opts));
  app.post("/v1/complete", (_req, res) => {
    res.json({ reached: true });
  });
  return app;
}

describe("live API guard", () => {
  it("refuses the real key with one line and nothing else, unless live use is allowed", async () => {
    const res = await (await serve(appWith(false))).post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ user: "hi" });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Live provider API use is blocked on this gateway (LLM_CAIRN_BLOCK_LIVE_API=1).", code: "LIVE_API_BLOCKED" });
    expect(LIVE_API_BLOCKED_MESSAGE).toBe("Live provider API use is blocked on this gateway (LLM_CAIRN_BLOCK_LIVE_API=1).");
  });

  it("lets the self key through (the local claude CLI, no API spend)", async () => {
    const res = await (await serve(appWith(false))).post("/v1/complete").set("Authorization", "Bearer self").send({ user: "hi" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("lets mock mode through: it never reaches a provider", async () => {
    const res = await (await serve(appWith(false))).post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ user: "hi", mode: "mock" });
    expect(res.status).toBe(200);
  });

  it("lets the real key through only when live use is allowed", async () => {
    const res = await (await serve(appWith(true))).post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ user: "hi" });
    expect(res.status).toBe(200);
  });

  it("lets router through when no cloud key can be billed", async () => {
    const res = await (await serve(appWith(false)))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${KEY}`)
      .send({ user: "hi", mode: "router", policy: "local_first" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("blocks router when a cloud key is configured, because failover could bill it", async () => {
    const res = await (await serve(appWith(false, { cloudKeysConfigured: true })))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${KEY}`)
      .send({ user: "hi", mode: "router" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
  });

  it("blocks router when the body carries a cloud key", async () => {
    const res = await (await serve(appWith(false)))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${KEY}`)
      .send({ user: "hi", mode: "router", keys: { anthropic: "sk-ant" } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
  });
});

const PROVIDER: KindTarget = { type: "provider", provider: "anthropic", model: "m-1", timeoutMs: 5000 };
const COMPATIBLE: KindTarget = { type: "openai-compatible", baseUrl: "http://model-host.local:1234/v1", model: "local-m", timeoutMs: 5000 };
const CLI: KindTarget = { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 };
const kindsWith = (light: KindTarget, heavy: KindTarget): KindsConfig => ({ light, heavy });
const send = async (app: express.Express, auth: string, body: object) =>
  (await serve(app)).post("/v1/complete").set("Authorization", `Bearer ${auth}`).send(body);

describe("live API guard with job kinds (judged by the kind's target)", () => {
  it("self + kind mapped to provider is blocked without the live flag", async () => {
    const res = await send(appWith(false, { judgeKinds: true, kinds: kindsWith(COMPATIBLE, PROVIDER) }), "self", { user: "hi", kind: "heavy" });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: LIVE_API_BLOCKED_MESSAGE, code: "LIVE_API_BLOCKED" });
  });

  it("real key + kind mapped to provider is blocked without the live flag", async () => {
    const res = await send(appWith(false, { judgeKinds: true, kinds: kindsWith(PROVIDER, CLI) }), KEY, { user: "hi", kind: "light" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
  });

  it("real key + kind mapped to openai-compatible passes without the live flag", async () => {
    const res = await send(appWith(false, { judgeKinds: true, kinds: kindsWith(COMPATIBLE, PROVIDER) }), KEY, { user: "hi", kind: "light" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("real key + kind mapped to cli passes the guard (the route enforces self-only)", async () => {
    const res = await send(appWith(false, { judgeKinds: true, kinds: kindsWith(PROVIDER, CLI) }), KEY, { user: "hi", kind: "heavy" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("kind mapped to provider passes with the live flag, for self and the real key", async () => {
    const app = appWith(true, { judgeKinds: true, kinds: kindsWith(PROVIDER, PROVIDER) });
    expect((await send(app, "self", { user: "hi", kind: "light" })).status).toBe(200);
    expect((await send(app, KEY, { user: "hi", kind: "heavy" })).status).toBe(200);
  });

  it("a kind with mode mock is still judged by its target", async () => {
    const res = await send(appWith(false, { judgeKinds: true, kinds: kindsWith(PROVIDER, CLI) }), "self", { user: "hi", kind: "light", mode: "mock" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
  });

  it("a kind with no kinds config passes (the route answers 503)", async () => {
    const res = await send(appWith(false, { judgeKinds: true }), KEY, { user: "hi", kind: "heavy" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("an unknown kind value keeps today's behaviour", async () => {
    const app = appWith(false, { judgeKinds: true, kinds: kindsWith(COMPATIBLE, CLI) });
    expect((await send(app, KEY, { user: "hi", kind: "medium" })).status).toBe(403);
    expect((await send(app, "self", { user: "hi", kind: "medium" })).status).toBe(200);
  });

  it("a prototype name like constructor is not a configured kind: real key blocked, self passes to the route", async () => {
    const app = appWith(false, { judgeKinds: true, kinds: kindsWith(COMPATIBLE, CLI) });
    expect((await send(app, KEY, { user: "hi", kind: "constructor" })).status).toBe(403);
    expect((await send(app, "self", { user: "hi", kind: "constructor" })).status).toBe(200);
  });

  it("on a route that does not take kinds, kind is ignored and the old rules apply", async () => {
    // /v1/research strips unknown fields, so a kind there must never open a path the real key can't use.
    const app = appWith(false, { kinds: kindsWith(COMPATIBLE, CLI) });
    const res = await send(app, KEY, { user: "hi", kind: "light", mode: "claude_only" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
    expect((await send(appWith(false), KEY, { user: "hi", kind: "heavy" })).status).toBe(403);
  });

  it.each([
    ["a hosted baseUrl", { type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "m", timeoutMs: 5000 }],
    ["an apiKey on a local host", { type: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m", apiKey: "sk-x", timeoutMs: 5000 }],
  ] as const)("openai-compatible with %s is paid: blocked for both keys without the live flag, passes with it", async (_n, t) => {
    const blocked = appWith(false, { judgeKinds: true, kinds: kindsWith(t as KindTarget, CLI) });
    for (const auth of ["self", KEY]) {
      const res = await send(blocked, auth, { user: "hi", kind: "light" });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("LIVE_API_BLOCKED");
    }
    expect((await send(appWith(true, { judgeKinds: true, kinds: kindsWith(t as KindTarget, CLI) }), KEY, { user: "hi", kind: "light" })).status).toBe(200);
  });
});

describe("default gateway config wiring", () => {
  it("lets a provider-mode request through the guard when LLM_CAIRN_BLOCK_LIVE_API is unset", async () => {
    const config = loadGatewayConfig({ LLM_CAIRN_API_KEYS: KEY });
    const res = await (await serve(appWith(!config.blockLiveApi, { cloudKeysConfigured: true })))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${KEY}`)
      .send({ user: "hi", mode: "router" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  it("blocks the same request when LLM_CAIRN_BLOCK_LIVE_API=1", async () => {
    const config = loadGatewayConfig({ LLM_CAIRN_API_KEYS: KEY, LLM_CAIRN_BLOCK_LIVE_API: "1" });
    const res = await (await serve(appWith(!config.blockLiveApi, { cloudKeysConfigured: true })))
      .post("/v1/complete")
      .set("Authorization", `Bearer ${KEY}`)
      .send({ user: "hi", mode: "router" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("LIVE_API_BLOCKED");
  });
});

describe("live API guard with an OPENAI_COMPATIBLE_* endpoint in the environment (router)", () => {
  const router = (app: express.Express) =>
    send(app, KEY, { user: "hi", mode: "router", policy: "local_first" });
  const guardFor = (c: { baseUrl?: string; model?: string; apiKey?: string }) =>
    appWith(false, { paidCompatibleReason: envCompatiblePaidReason(c) });

  it("BLOCK=1 + https remote endpoint with an apiKey: router is 403 LIVE_API_BLOCKED", async () => {
    const res = await router(guardFor({ baseUrl: "https://openrouter.example/api/v1", model: "m", apiKey: "sk-or" }));
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: LIVE_API_BLOCKED_MESSAGE, code: "LIVE_API_BLOCKED" });
  });

  it("BLOCK=1 + remote keyless endpoint: router is blocked (non-local host counts as paid)", async () => {
    expect((await router(guardFor({ baseUrl: "https://remote.example/v1", model: "m" }))).status).toBe(403);
  });

  it("BLOCK=1 + local keyless endpoint: router is still allowed", async () => {
    expect((await router(guardFor({ baseUrl: "http://127.0.0.1:1234/v1", model: "m" }))).status).toBe(200);
  });

  it("an endpoint with no model is not registered, so it does not block", async () => {
    expect((await router(guardFor({ baseUrl: "https://remote.example/v1", apiKey: "k" }))).status).toBe(200);
  });

  it("with the guard off, a paid endpoint is allowed", async () => {
    const app = appWith(true, { paidCompatibleReason: envCompatiblePaidReason({ baseUrl: "https://x.example/v1", model: "m", apiKey: "k" }) });
    expect((await router(app)).status).toBe(200);
  });
});
