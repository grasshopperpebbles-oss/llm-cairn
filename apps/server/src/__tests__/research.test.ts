import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeResearchRoute } from "../routes/research.js";
import type { KeyBundle } from "../lib/buildOrchestrator.js";

const TEST_KEY = "X".repeat(40);

function makeTestApp(deps: { envKeys?: KeyBundle; defaultTimeoutMs?: number } = {}) {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/v1/research", makeServiceAuth([{ key: TEST_KEY }]));
  app.post(
    "/v1/research",
    makeResearchRoute({
      envKeys: deps.envKeys ?? {},
      defaultTimeoutMs: deps.defaultTimeoutMs ?? 5000,
    })
  );
  return app;
}

const SCHEMA = {
  type: "object",
  required: ["title"],
  properties: { title: { type: "string", minLength: 3 } },
};

describe("POST /v1/research self scope", () => {
  it("refuses 'self' (research is not a self route)", async () => {
    const r = await (await serve(makeTestApp())).post("/v1/research").set("Authorization", "Bearer self").send({});
    expect(r.status).toBe(401);
  });
});

describe("POST /v1/research", () => {
  let app: express.Express;
  beforeEach(() => {
    app = makeTestApp();
  });

  it("200 happy path with mode=mock", async () => {
    const r = await (await serve(app))
      .post("/v1/research")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ goal: "anything", jsonSchema: SCHEMA, mode: "mock" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ providerUsed: "mock", attemptCount: 1, fallbackOccurred: false });
    expect(Array.isArray(r.body.sources)).toBe(true);
  });

  it("400 missing goal", async () => {
    const r = await (await serve(app))
      .post("/v1/research")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ jsonSchema: SCHEMA, mode: "mock" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_REQUEST");
  });

  it("400 missing jsonSchema", async () => {
    const r = await (await serve(app))
      .post("/v1/research")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ goal: "x", mode: "mock" });
    expect(r.status).toBe(400);
  });

  it("401 missing auth", async () => {
    const r = await (await serve(app))
      .post("/v1/research")
      .send({ goal: "x", jsonSchema: SCHEMA, mode: "mock" });
    expect(r.status).toBe(401);
  });

  it("503 when claude_only and Anthropic not configured", async () => {
    const r = await (await serve(app))
      .post("/v1/research")
      .set("Authorization", `Bearer ${TEST_KEY}`)
      .send({ goal: "x", jsonSchema: SCHEMA, mode: "claude_only" });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("PROVIDER_NOT_CONFIGURED");
  });

  it("accepts timeoutMs 600000, rejects 600001", async () => {
    const send = async (timeoutMs: number) => (await serve(app)).post("/v1/research").set("Authorization", `Bearer ${TEST_KEY}`).send({ goal: "g", jsonSchema: SCHEMA, mode: "mock", timeoutMs });
    expect((await send(600000)).status).toBe(200);
    expect((await send(600001)).status).toBe(400);
  });
});
