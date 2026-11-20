import { describe, it, expect } from "vitest";
import { DEFAULT_REGISTRY, loadRegistry, withConfiguredLocalModel } from "../registry.js";

describe("DEFAULT_REGISTRY", () => {
  it("has entries for all five providers", () => {
    const providers = new Set(DEFAULT_REGISTRY.map((e) => e.provider));
    for (const p of ["anthropic", "openai", "gemini", "grok", "ollama"]) {
      expect(providers.has(p as any)).toBe(true);
    }
  });
  it("marks every local (ollama) model as non-web-search", () => {
    for (const e of DEFAULT_REGISTRY.filter((e) => e.location === "local")) {
      expect(e.provider).toBe("ollama");
      expect(e.supportsWebSearch).toBe(false);
    }
  });
  it("every entry carries a source + sourcedAt", () => {
    for (const e of DEFAULT_REGISTRY) {
      expect(typeof e.source).toBe("string");
      expect(e.sourcedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("loadRegistry", () => {
  it("returns a valid override array unchanged", () => {
    const override = [{ id: "x", provider: "openai", modelId: "gpt-x", location: "cloud",
      tiers: { cost: "cheap", latency: "fast", quality: "strong" }, capabilities: {},
      supportsWebSearch: true, source: "s", sourcedAt: "2026-07-05" }];
    expect(loadRegistry(override)).toHaveLength(1);
  });
  it("throws on a non-array", () => {
    expect(() => loadRegistry({})).toThrow(/must be an array/);
  });
  it("throws on invalid provider", () => {
    expect(() => loadRegistry([{ id: "x", provider: "nope", modelId: "m" }])).toThrow(/invalid provider/);
  });
});

describe("withConfiguredLocalModel", () => {
  it("adds the named model to the default registry without editing that registry", () => {
    const before = DEFAULT_REGISTRY.length;
    const registry = withConfiguredLocalModel(undefined, "local-model");
    expect(DEFAULT_REGISTRY).toHaveLength(before);
    expect(registry?.[0]).toMatchObject({
      provider: "openai-compatible",
      modelId: "local-model",
      location: "local",
    });
    expect(registry?.some((entry) => entry.provider === "ollama")).toBe(true);
  });

  it("leaves an override that already names the provider alone", () => {
    const override = [{ id: "x", provider: "openai-compatible" as const, modelId: "operator-model", location: "local" as const,
      tiers: { cost: "cheap" as const, latency: "fast" as const, quality: "basic" as const }, capabilities: {},
      supportsWebSearch: false, source: "s", sourcedAt: "2026-07-05" }];
    expect(withConfiguredLocalModel(override, "other-model")).toBe(override);
  });

  it("returns the registry unchanged when no model is configured", () => {
    expect(withConfiguredLocalModel(undefined, undefined)).toBeUndefined();
  });
});
