import { describe, it, expect, vi } from "vitest";
import { Orchestrator, OrchestratorError } from "../orchestrator.js";
import type { LLMProvider } from "../types.js";
import type { ModelRegistry } from "../router/index.js";

function ok(name: string, text = "OK"): LLMProvider {
  return {
    name: name as any,
    generate: vi.fn(async (req: any) => ({ text, model: req.model ?? name, usage: { inputTokens: 1, outputTokens: 1 } })),
    supportsWebSearch: () => false,
    webSearch: async () => { throw new Error("no"); },
  };
}
function overloaded(name: string): LLMProvider {
  return {
    name: name as any,
    generate: vi.fn(async () => { const e: any = new Error("overloaded"); e.status = 529; throw e; }),
    supportsWebSearch: () => false,
    webSearch: async () => { throw new Error("no"); },
  };
}

const REG: ModelRegistry = [
  { id: "a-local", provider: "ollama", modelId: "qwen-x", location: "local",
    tiers: { cost: "cheap", latency: "fast", quality: "strong" }, capabilities: { code: true },
    supportsWebSearch: false, source: "s", sourcedAt: "2026-07-05" },
  { id: "b-cloud", provider: "openai", modelId: "gpt-x", location: "cloud",
    tiers: { cost: "standard", latency: "fast", quality: "strong" }, capabilities: { code: true },
    supportsWebSearch: true, source: "s", sourcedAt: "2026-07-05" },
];

describe("Orchestrator — router mode (complete)", () => {
  it("selects the local-first primary and reports routing metadata", async () => {
    const o = new Orchestrator({ providers: { ollama: ok("ollama"), openai: ok("openai") }, defaultTimeoutMs: 5000, registry: REG });
    const r = await o.complete({ user: "code this", mode: "router", task: "coding", policy: "local_first" });
    expect(r.providerUsed).toBe("ollama");
    expect(r.routing?.selected).toEqual({ provider: "ollama", modelId: "qwen-x" });
    expect(r.routing?.task).toBe("coding");
    expect(r.fallbackOccurred).toBe(false);
  });

  it("advances the failover chain on a retryable upstream error", async () => {
    const o = new Orchestrator({ providers: { ollama: overloaded("ollama"), openai: ok("openai", "CLOUD") }, defaultTimeoutMs: 5000, registry: REG });
    const r = await o.complete({ user: "code this", mode: "router", task: "coding", policy: "local_first" });
    expect(r.providerUsed).toBe("openai");
    expect(r.text).toBe("CLOUD");
    expect(r.fallbackOccurred).toBe(true);
    expect(r.routing?.attempts[0]).toMatchObject({ provider: "ollama" });
  });

  it("does NOT advance the chain on a JSON validation failure", async () => {
    const badJson: LLMProvider = {
      name: "ollama",
      generate: vi.fn(async () => ({ text: "not json", model: "qwen-x" })),
      supportsWebSearch: () => false, webSearch: async () => { throw new Error("no"); },
    };
    const cloud = ok("openai", '{"ok":true}');
    const o = new Orchestrator({ providers: { ollama: badJson, openai: cloud }, defaultTimeoutMs: 5000, registry: REG });
    await expect(o.complete({
      user: "x", mode: "router", task: "coding", policy: "local_first",
      jsonSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
    })).rejects.toMatchObject({ code: "JSON_VALIDATION_FAILED" });
    expect((cloud.generate as any)).not.toHaveBeenCalled();
  });

  it("throws PROVIDER_NOT_CONFIGURED when no candidate is available", async () => {
    const o = new Orchestrator({ providers: { mock: ok("mock") }, defaultTimeoutMs: 5000, registry: REG });
    await expect(o.complete({ user: "x", mode: "router", task: "coding", policy: "cost" }))
      .rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
  });
});
