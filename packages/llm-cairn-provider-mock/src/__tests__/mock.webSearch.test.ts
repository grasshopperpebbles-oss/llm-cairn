import { describe, it, expect } from "vitest";
import { MockProvider } from "../index.js";

describe("MockProvider.webSearch()", () => {
  it("returns deterministic JSON matching the schema", async () => {
    const provider = new MockProvider();
    const schema = {
      type: "object",
      required: ["title", "url"],
      properties: {
        title: { type: "string", minLength: 3 },
        url: { type: "string" },
      },
    };
    const a = await provider.webSearch({ user: "research X", jsonSchema: schema });
    const b = await provider.webSearch({ user: "research X", jsonSchema: schema });
    expect(a.text).toBe(b.text);
    const parsed = JSON.parse(a.text);
    expect(typeof parsed.title).toBe("string");
    expect(parsed.title.length).toBeGreaterThanOrEqual(3);
  });

  it("returns at least one ResearchSource", async () => {
    const provider = new MockProvider();
    const schema = { type: "object", required: ["x"], properties: { x: { type: "string" } } };
    const r = await provider.webSearch({ user: "q", jsonSchema: schema });
    expect(r.sources.length).toBeGreaterThanOrEqual(1);
    expect(r.sources[0]).toMatchObject({
      url: expect.any(String),
      title: expect.any(String),
      accessedAt: expect.any(String),
    });
  });

  it("reports searchCallsUsed >= 1 and a model identifier", async () => {
    const provider = new MockProvider();
    const schema = { type: "object", required: ["x"], properties: { x: { type: "string" } } };
    const r = await provider.webSearch({ user: "q", jsonSchema: schema });
    expect(r.searchCallsUsed).toBeGreaterThanOrEqual(1);
    expect(r.model).toBe("mock-search-1.0");
  });

  it("supportsWebSearch() returns true", () => {
    const provider = new MockProvider();
    expect(provider.supportsWebSearch()).toBe(true);
  });
});
