import { describe, it, expect } from "vitest";
import { selectChain } from "../selectChain.js";
import type { ModelEntry, ModelRegistry } from "../types.js";

const mk = (over: Partial<ModelEntry>): ModelEntry => ({
  id: over.id ?? "id", provider: "openai", modelId: over.modelId ?? "m", location: "cloud",
  tiers: { cost: "standard", latency: "medium", quality: "strong" },
  capabilities: {}, supportsWebSearch: true, source: "s", sourcedAt: "2026-07-05", ...over,
});

const FIXTURE: ModelRegistry = [
  mk({ id: "claude", provider: "anthropic", modelId: "claude-x", location: "cloud",
       tiers: { cost: "premium", latency: "medium", quality: "frontier" },
       capabilities: { code: true, longContext: true }, supportsWebSearch: true }),
  mk({ id: "openai", provider: "openai", modelId: "gpt-x", location: "cloud",
       tiers: { cost: "standard", latency: "fast", quality: "strong" },
       capabilities: { code: true, longContext: true }, supportsWebSearch: true }),
  mk({ id: "qwen", provider: "ollama", modelId: "qwen-x", location: "local",
       tiers: { cost: "cheap", latency: "fast", quality: "strong" },
       capabilities: { code: true }, supportsWebSearch: false }),
];
const ALL = new Set(["anthropic", "openai", "ollama"]);

describe("selectChain", () => {
  it("local_first puts a local model first when it satisfies the task", () => {
    const { chain } = selectChain({ task: "coding", policy: "local_first", availableProviders: ALL, registry: FIXTURE });
    expect(chain[0].provider).toBe("ollama");
  });

  it("local_first calls the configured local model before the static fleet", () => {
    const reg = [...FIXTURE, mk({
      id: "configured-openai-compatible", provider: "openai-compatible", modelId: "local-model",
      location: "local", tiers: { cost: "cheap", latency: "medium", quality: "strong" },
      capabilities: { code: true, longContext: true }, supportsWebSearch: false,
    })];
    const { chain } = selectChain({
      task: "general", policy: "local_first",
      availableProviders: new Set([...ALL, "openai-compatible"]), registry: reg,
    });
    expect(chain[0]).toMatchObject({ provider: "openai-compatible", modelId: "local-model" });
    expect(chain.some((entry) => entry.provider === "ollama")).toBe(true);
  });

  it("quality puts a frontier model first", () => {
    const { chain } = selectChain({ task: "coding", policy: "quality", availableProviders: ALL, registry: FIXTURE });
    expect(chain[0].id).toBe("claude");
  });

  it("quality still prefers a frontier cloud model over the configured local model", () => {
    const reg = [...FIXTURE, mk({
      id: "configured-openai-compatible", provider: "openai-compatible", modelId: "local-model",
      location: "local", tiers: { cost: "cheap", latency: "medium", quality: "strong" },
      capabilities: { code: true, longContext: true }, supportsWebSearch: false,
    })];
    const { chain } = selectChain({
      task: "coding", policy: "quality",
      availableProviders: new Set([...ALL, "openai-compatible"]), registry: reg,
    });
    expect(chain[0].id).toBe("claude");
  });

  it("BYOK gate: a provider with no key is filtered out", () => {
    const { chain } = selectChain({ task: "coding", policy: "quality",
      availableProviders: new Set(["openai", "ollama"]), registry: FIXTURE });
    expect(chain.find((e) => e.provider === "anthropic")).toBeUndefined();
  });

  it("architecture requires longContext + strong+; drops incapable models", () => {
    const reg = [...FIXTURE, mk({ id: "gemma", provider: "ollama", modelId: "gemma-x", location: "local",
      tiers: { cost: "cheap", latency: "fast", quality: "basic" }, capabilities: {}, supportsWebSearch: false })];
    const { chain } = selectChain({ task: "architecture", policy: "quality",
      availableProviders: new Set([...ALL, "ollama"]), registry: reg });
    expect(chain.find((e) => e.id === "gemma")).toBeUndefined();
  });

  it("forResearch excludes non-web-search (local) models", () => {
    const { chain } = selectChain({ task: "general", policy: "local_first",
      availableProviders: ALL, forResearch: true, registry: FIXTURE });
    expect(chain.every((e) => e.supportsWebSearch)).toBe(true);
    expect(chain.find((e) => e.provider === "ollama")).toBeUndefined();
  });

  it("returns an empty chain when nothing is available", () => {
    const { chain } = selectChain({ task: "coding", policy: "cost",
      availableProviders: new Set(), registry: FIXTURE });
    expect(chain).toEqual([]);
  });

  it("pin promotes a valid candidate to primary, keeping the rest as failover", () => {
    const { chain } = selectChain({ task: "coding", policy: "quality",
      availableProviders: ALL, registry: FIXTURE, pinnedModelId: "gpt-x" });
    expect(chain[0].modelId).toBe("gpt-x");
    expect(chain.length).toBe(3);
  });
});
