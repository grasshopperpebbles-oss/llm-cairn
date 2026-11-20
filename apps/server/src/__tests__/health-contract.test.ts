import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeReadyRoute } from "../routes/ready.js";
import { makeCapabilitiesRoute } from "../routes/capabilities.js";

const TEST_KEY = "Y".repeat(40);

describe("GET /health/ready", () => {
  let app: express.Express;
  beforeEach(() => {
    app = express();
    app.use("/health/ready", makeServiceAuth([{ key: TEST_KEY }]));
    app.get("/health/ready", makeReadyRoute({ envKeys: {}, defaultTimeoutMs: 5000 }));
  });

  it("requires auth", async () => {
    const r = await (await serve(app)).get("/health/ready");
    expect(r.status).toBe(401);
  });

  it("returns 200 after authenticated mock completion", async () => {
    const r = await (await serve(app)).get("/health/ready").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, ready: true, providerUsed: "mock" });
  });
});

describe("GET /v1/capabilities", () => {
  it("requires auth and lists capabilities", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities",
      makeCapabilitiesRoute({
        envKeys: {},
        streamingProviders: ["mock", "openai", "openai-compatible"],
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    const denied = await (await serve(app)).get("/v1/capabilities");
    expect(denied.status).toBe(401);

    const r = await (await serve(app)).get("/v1/capabilities").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const ids = r.body.capabilities.map((c: { id: string }) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining(["completion", "local-runtime", "hosted-providers", "agent-runs", "streaming"])
    );
    const streaming = r.body.capabilities.find((c: { id: string }) => c.id === "streaming");
    expect(streaming.value).toBe("supported");
    // The streaming fact is derived from the providers that implement stream(), not declared.
    expect(streaming.sourceKind).toBe("configuration");
    expect(streaming.source).toBe("configured providers");
    expect(streaming.summary).toMatch(/mock/i);
    expect(streaming.summary).toMatch(/POST \/v1\/stream/);
  });

  it("reports intent routing as a declared, experimental capability", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities",
      makeCapabilitiesRoute({
        envKeys: {},
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    const r = await (await serve(app)).get("/v1/capabilities").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    const routing = r.body.capabilities.find((c: { id: string }) => c.id === "intent-routing");
    expect(routing).toBeDefined();
    expect(routing.value).toBe("supported");
    expect(routing.sourceKind).toBe("declaration");
    expect(routing.source).toBe("mode:router");
    expect(routing.summary).toMatch(/experimental/i);
    expect(routing.summary).toMatch(/per-request/i);
    expect(routing.summary).toMatch(/task/);
    expect(routing.summary).toMatch(/policy/);
  });

  it("GET /v1/capabilities/intent-routing is 200 with no providers configured", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/intent-routing")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.capability.value).toBe("supported");
  });

  // `local-runtime` means "a
  // local runtime is reachable", not "Ollama is reachable". These four pin that
  // meaning, including which endpoint `source` names.
  it("reports local-runtime supported when a compatible endpoint answers, naming it", async () => {
    const seen: string[] = [];
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        openaiCompatibleBaseUrl: "http://127.0.0.1:1234/v1",
        fetchImplementation: async (input: any) => {
          seen.push(String(input));
          return new Response("{}", { status: 200 }) as any;
        },
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/local-runtime")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.capability.value).toBe("supported");
    expect(r.body.capability.source).toBe("http://127.0.0.1:1234/v1");
    expect(r.body.capability.summary).toMatch(/OpenAI-compatible endpoint/);
    // Asked the configured endpoint first, and stopped once it answered.
    expect(seen).toEqual(["http://127.0.0.1:1234/v1/models"]);
  });

  it("falls back to Ollama when the compatible endpoint is down", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        openaiCompatibleBaseUrl: "http://127.0.0.1:1234/v1",
        ollamaBaseUrl: "http://127.0.0.1:11434",
        fetchImplementation: async (input: any) => {
          if (String(input).includes(":1234")) throw new Error("refused");
          return new Response("{}", { status: 200 }) as any;
        },
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/local-runtime")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.capability.value).toBe("supported");
    expect(r.body.capability.source).toBe("http://127.0.0.1:11434");
    expect(r.body.capability.summary).toMatch(/Ollama/);
  });

  it("reports unsupported only when every configured local runtime fails, and says which", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        openaiCompatibleBaseUrl: "http://127.0.0.1:1234/v1",
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/local-runtime")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(503);
    expect(r.body.capability.value).toBe("unsupported");
    expect(r.body.capability.summary).toMatch(/OpenAI-compatible endpoint was unreachable/);
    expect(r.body.capability.summary).toMatch(/Ollama was unreachable/);
  });

  it("GET /v1/capabilities/local-runtime returns 503 when its only candidate, Ollama, is unreachable", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/local-runtime")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(503);
    expect(r.body.capability.value).toBe("unsupported");
    expect(r.body.capability.summary).toMatch(/Ollama was unreachable/);
    expect(r.body.capability.summary).not.toMatch(/OpenAI-compatible/);
  });

  it("GET /v1/capabilities/hosted-providers is 200 when a key is configured", async () => {
    const app = express();
    app.use("/v1/capabilities", makeServiceAuth([{ key: TEST_KEY }]));
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: { anthropic: "sk-test" },
        fetchImplementation: async () => ({ ok: true } as Response),
      })
    );
    const r = await (await serve(app))
      .get("/v1/capabilities/hosted-providers")
      .set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.capability.value).toBe("supported");
  });
});

describe("GET /v1/capabilities — streaming is derived, not declared", () => {
  // The fact reports the providers that actually implement stream().
  function appWith(streamingProviders: string[]) {
    const app = express();
    app.get(
      "/v1/capabilities/:id",
      makeCapabilitiesRoute({
        envKeys: {},
        streamingProviders,
        fetchImplementation: async () => {
          throw new Error("refused");
        },
      })
    );
    return app;
  }

  async function streamingFact(providers: string[]) {
    // The :id route answers { ok, capability, observedAt } -- and 503 when the
    // capability is unsupported, which is the contract, not a failure.
    const r = await (await serve(appWith(providers))).get("/v1/capabilities/streaming");
    return r.body.capability;
  }

  it("is configuration-sourced rather than a declaration", async () => {
    const f = await streamingFact(["mock", "openai"]);
    expect(f.sourceKind).toBe("configuration");
  });

  it("names the providers that can stream", async () => {
    const f = await streamingFact(["mock", "openai", "openai-compatible"]);
    expect(f.value).toBe("supported");
    expect(f.summary).toMatch(/openai-compatible/);
    expect(f.summary).toMatch(/openai/);
    expect(f.summary).toMatch(/POST \/v1\/stream/);
  });

  it("no longer claims provider streaming is unavailable once a provider streams", async () => {
    const f = await streamingFact(["mock", "openai"]);
    expect(f.summary).not.toMatch(/not yet/i);
  });

  it("reports unsupported when nothing configured can stream", async () => {
    const f = await streamingFact([]);
    expect(f.value).toBe("unsupported");
  });
});
