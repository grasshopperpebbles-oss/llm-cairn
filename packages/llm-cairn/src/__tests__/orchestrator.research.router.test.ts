import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider, WebSearchResponse } from "../types.js";
import type { ModelRegistry } from "../router/index.js";

const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

function searcher(name: string): LLMProvider {
  return {
    name: name as any,
    generate: async () => ({ text: "{}", model: name }),
    supportsWebSearch: () => true,
    webSearch: vi.fn(async (): Promise<WebSearchResponse> => ({
      text: '{"ok":true}', usage: { inputTokens: 1, outputTokens: 1 }, model: name,
      sources: [{ url: "https://ex.com", title: "ex", accessedAt: "2026-01-01T00:00:00.000Z" }],
      searchCallsUsed: 1,
    })),
  };
}

const REG: ModelRegistry = [
  { id: "local", provider: "ollama", modelId: "qwen-x", location: "local",
    tiers: { cost: "cheap", latency: "fast", quality: "strong" }, capabilities: { code: true },
    supportsWebSearch: false, source: "s", sourcedAt: "2026-07-05" },
  { id: "cloud", provider: "openai", modelId: "gpt-x", location: "cloud",
    tiers: { cost: "standard", latency: "fast", quality: "strong" }, capabilities: {},
    supportsWebSearch: true, source: "s", sourcedAt: "2026-07-05" },
];

describe("Orchestrator — router mode (research)", () => {
  it("routes only to web-search-capable providers and never to local", async () => {
    const o = new Orchestrator({ providers: { ollama: searcher("ollama"), openai: searcher("openai") }, defaultTimeoutMs: 5000, registry: REG });
    const r = await o.research({ goal: "find x", jsonSchema: SCHEMA, mode: "router", policy: "local_first" });
    expect(r.providerUsed).toBe("openai");
    expect(r.routing?.selected.provider).toBe("openai");
  });

  it("throws WEB_SEARCH_UNSUPPORTED when no grounding provider is available", async () => {
    const o = new Orchestrator({ providers: { ollama: searcher("ollama") }, defaultTimeoutMs: 5000, registry: REG });
    await expect(o.research({ goal: "x", jsonSchema: SCHEMA, mode: "router" }))
      .rejects.toMatchObject({ code: "WEB_SEARCH_UNSUPPORTED" });
  });
});
