import { describe, it, expect } from "vitest";
import { comparatorFor } from "../policies.js";
import type { ModelEntry } from "../types.js";

const mk = (over: Partial<ModelEntry>): ModelEntry => ({
  id: "id", provider: "openai", modelId: "m", location: "cloud",
  tiers: { cost: "standard", latency: "medium", quality: "strong" },
  capabilities: {}, supportsWebSearch: true, source: "s", sourcedAt: "2026-07-05", ...over,
});

describe("comparatorFor", () => {
  it("cost puts cheaper first", () => {
    const cheap = mk({ id: "a", tiers: { cost: "cheap", latency: "medium", quality: "strong" } });
    const premium = mk({ id: "b", tiers: { cost: "premium", latency: "medium", quality: "frontier" } });
    expect([premium, cheap].sort(comparatorFor("cost"))[0]).toBe(cheap);
  });
  it("quality puts higher quality first", () => {
    const strong = mk({ id: "a", tiers: { cost: "cheap", latency: "fast", quality: "strong" } });
    const frontier = mk({ id: "b", tiers: { cost: "premium", latency: "slow", quality: "frontier" } });
    expect([strong, frontier].sort(comparatorFor("quality"))[0]).toBe(frontier);
  });
  it("local_first puts local before cloud", () => {
    const cloud = mk({ id: "a", location: "cloud" });
    const local = mk({ id: "b", location: "local" });
    expect([cloud, local].sort(comparatorFor("local_first"))[0]).toBe(local);
  });
  it("local_first puts the configured endpoint ahead of a stronger local fleet model", () => {
    const fleet = mk({
      id: "ollama-heavy", provider: "ollama", location: "local",
      tiers: { cost: "premium", latency: "slow", quality: "frontier" },
    });
    const configured = mk({
      id: "configured-openai-compatible", provider: "openai-compatible", location: "local",
      tiers: { cost: "cheap", latency: "medium", quality: "strong" },
    });
    expect([fleet, configured].sort(comparatorFor("local_first"))[0]).toBe(configured);
  });
  it("latency puts faster first", () => {
    const fast = mk({ id: "a", tiers: { cost: "premium", latency: "fast", quality: "basic" } });
    const slow = mk({ id: "b", tiers: { cost: "cheap", latency: "slow", quality: "frontier" } });
    expect([slow, fast].sort(comparatorFor("latency"))[0]).toBe(fast);
  });
  it("is deterministic on ties via id", () => {
    const x = mk({ id: "x" });
    const y = mk({ id: "y" });
    expect([y, x].sort(comparatorFor("balanced"))).toEqual([x, y]);
  });
});
