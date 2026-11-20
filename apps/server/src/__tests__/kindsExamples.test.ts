import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadKindsConfig, isPaidTarget } from "../lib/kinds/config.js";

const EXAMPLE = fileURLToPath(new URL("../../../../examples/kinds.example.json", import.meta.url));

describe("examples/kinds.example.json", () => {
  it("loads", () => {
    expect(() => loadKindsConfig(EXAMPLE)).not.toThrow();
  });

  it("maps light to an openai-compatible local endpoint", () => {
    const c = loadKindsConfig(EXAMPLE);
    expect(c.light).toMatchObject({
      type: "openai-compatible",
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "your-local-model",
    });
  });

  it("maps heavy to the anthropic provider", () => {
    const c = loadKindsConfig(EXAMPLE);
    expect(c.heavy).toMatchObject({ type: "provider", provider: "anthropic", model: "claude-sonnet-5-5" });
  });

  it("defines a cli kind for the self path", () => {
    const c = loadKindsConfig(EXAMPLE);
    expect(c["dev-claude"]).toMatchObject({ type: "cli", cli: "claude" });
  });

  it("holds no apiKey, and only the heavy kind counts as paid", () => {
    const c = loadKindsConfig(EXAMPLE);
    expect(readFileSync(EXAMPLE, "utf8")).not.toMatch(/apiKey/i);
    expect(isPaidTarget(c.light)).toBe(false);
    expect(isPaidTarget(c["dev-claude"]!)).toBe(false);
    expect(isPaidTarget(c.heavy)).toBe(true);
  });
});
