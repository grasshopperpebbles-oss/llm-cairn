import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildOrchestrator } from "../lib/buildOrchestrator.js";

// These tests assert that Ollama is always constructed and that a router request
// therefore fails at the NETWORK layer (UPSTREAM_UNREACHABLE), never at configuration
// (PROVIDER_NOT_CONFIGURED). That must hold whether or not a real Ollama daemon happens
// to be running on this machine — so we pin OLLAMA_BASE_URL to a closed port, forcing a
// deterministic connection-refused instead of depending on :11434 being dead.
describe("buildOrchestrator", () => {
  const DEAD_OLLAMA = "http://127.0.0.1:1";
  let prevOllamaBaseUrl: string | undefined;
  beforeAll(() => {
    prevOllamaBaseUrl = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = DEAD_OLLAMA;
  });
  afterAll(() => {
    if (prevOllamaBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = prevOllamaBaseUrl;
  });

  it("always constructs an Ollama provider (no key needed) and routes to it", async () => {
    const o = buildOrchestrator({ envKeys: {}, defaultTimeoutMs: 5000 });
    // ollama is present in the provider set → router selects/attempts it for a local task
    // rather than rejecting up front for lack of configuration. The default registry has
    // several local (ollama) chain entries for coding/local_first, so every attempt is
    // against ollama and each fails at the network layer (mapped to UPSTREAM_UNREACHABLE,
    // retryable) before the chain is exhausted (ALL_PROVIDERS_FAILED) — never
    // PROVIDER_NOT_CONFIGURED.
    const err = await o
      .complete({ user: "x", mode: "router", task: "coding", policy: "local_first" })
      .catch((e) => e);
    expect(err.code).not.toBe("PROVIDER_NOT_CONFIGURED");
    const attempts = (err.details as { attempts: Array<{ provider: string; error: string }> }).attempts;
    expect(attempts.length).toBeGreaterThan(0);
    for (const attempt of attempts) {
      expect(attempt.provider).toBe("ollama");
      expect(attempt.error).toMatch(/upstream unreachable/i);
    }
  });

  it("constructs Grok when a grok key is provided", async () => {
    const o = buildOrchestrator({ envKeys: {}, requestKeys: { grok: "xai-key" }, defaultTimeoutMs: 5000 });
    // grok present → router 'coding/quality' can pick it; call will hit the network (mapped error), not PROVIDER_NOT_CONFIGURED.
    const err = await o.complete({ user: "x", mode: "router", task: "coding", policy: "quality" }).catch((e) => e);
    expect(err.code).not.toBe("PROVIDER_NOT_CONFIGURED");
  });

  it("calls the configured local model before the Ollama fleet", async () => {
    const o = buildOrchestrator({
      envKeys: {},
      defaultTimeoutMs: 5000,
      openaiCompatible: { baseUrl: "http://127.0.0.1:1/v1", model: "local-model" },
    });
    const err = await o
      .complete({ user: "x", mode: "router", policy: "local_first" })
      .catch((e) => e);
    expect(err.code).toBe("ALL_PROVIDERS_FAILED");
    const attempts = (err.details as { attempts: Array<{ provider: string; modelId: string }> }).attempts;
    expect(attempts[0]).toMatchObject({ provider: "openai-compatible", modelId: "local-model" });
    expect(attempts.some((attempt) => attempt.provider === "ollama")).toBe(true);
  });

  it("honors args.registry (overrides the default registry) instead of loading from LLM_REGISTRY_PATH", async () => {
    const o = buildOrchestrator({
      envKeys: {},
      defaultTimeoutMs: 5000,
      registry: [
        {
          id: "custom-ollama-test-entry",
          provider: "ollama",
          modelId: "custom-test-model",
          location: "local",
          tiers: { cost: "cheap", latency: "fast", quality: "basic" },
          capabilities: { code: true },
          supportsWebSearch: false,
          source: "test",
          sourcedAt: "2026-07-05",
        },
      ],
    });
    const err = await o
      .complete({ user: "x", mode: "router", task: "coding", policy: "local_first" })
      .catch((e) => e);
    expect(err.code).not.toBe("PROVIDER_NOT_CONFIGURED");
    const attempts = (err.details as { attempts: Array<{ modelId: string }> }).attempts;
    expect(attempts.length).toBeGreaterThan(0);
    for (const attempt of attempts) {
      expect(attempt.modelId).toBe("custom-test-model");
    }
  });
});
