import { describe, it, expect } from "vitest";
import { MockProvider } from "../index.js";

describe("MockProvider", () => {
  it("has name 'mock'", () => {
    const provider = new MockProvider();
    expect(provider.name).toBe("mock");
  });

  it("returns deterministic output for the same input", async () => {
    const provider = new MockProvider();
    const req = { system: "Be helpful.", user: "Hello world", temperature: 0.5 };
    const a = await provider.generate(req);
    const b = await provider.generate(req);
    expect(a.text).toBe(b.text);
  });

  it("produces different output when temperature changes", async () => {
    const provider = new MockProvider();
    const a = await provider.generate({ user: "Hi", temperature: 0.2 });
    const b = await provider.generate({ user: "Hi", temperature: 0.9 });
    expect(a.text).not.toBe(b.text);
  });

  it("returns plain string output without jsonSchema", async () => {
    const provider = new MockProvider();
    const r = await provider.generate({ user: "Talk about cats" });
    expect(typeof r.text).toBe("string");
    expect(r.text).toContain("cats");
  });

  it("returns valid JSON when jsonSchema is provided", async () => {
    const provider = new MockProvider();
    const schema = {
      type: "object",
      required: ["title", "count"],
      properties: {
        title: { type: "string", minLength: 3 },
        count: { type: "integer", minimum: 0, maximum: 10 },
      },
    };
    const r = await provider.generate({ user: "Anything", jsonSchema: schema });
    const parsed = JSON.parse(r.text);
    expect(typeof parsed.title).toBe("string");
    expect(parsed.title.length).toBeGreaterThanOrEqual(3);
    expect(Number.isInteger(parsed.count)).toBe(true);
    expect(parsed.count).toBeGreaterThanOrEqual(0);
    expect(parsed.count).toBeLessThanOrEqual(10);
  });

  it("returns usage with non-negative token counts", async () => {
    const provider = new MockProvider();
    const r = await provider.generate({ user: "Hi" });
    expect(r.usage).toBeDefined();
    expect(r.usage!.inputTokens).toBeGreaterThanOrEqual(0);
    expect(r.usage!.outputTokens).toBeGreaterThanOrEqual(0);
  });

  it("returns a stable model identifier", async () => {
    const provider = new MockProvider();
    const r = await provider.generate({ user: "Hi" });
    expect(r.model).toBe("mock-1.0");
  });

  // Regression: previously, `generateForSchema` incremented its depth bound
  // by `key.length` for required keys and by `i` for array items. That trick
  // varied sibling outputs but also caused the depth limit to fire on any
  // required key longer than ~9 chars — silently returning `null` for the
  // entire subtree. A schema of the shape root -> required "candidates" array
  // -> object with required long-named keys inside "scores" returned
  // `{"candidates":null}` and failed validation.
  it("handles nested array-of-objects schemas with long required key names (regression)", async () => {
    const provider = new MockProvider();
    const schema = {
      type: "object",
      required: ["candidates"],
      properties: {
        candidates: {
          type: "array",
          minItems: 5,
          maxItems: 8,
          items: {
            type: "object",
            required: ["title", "rationale", "scores", "total"],
            properties: {
              title: { type: "string", minLength: 8, maxLength: 200 },
              rationale: { type: "string", minLength: 8, maxLength: 400 },
              scores: {
                type: "object",
                required: [
                  "clarity",
                  "specificity",
                  "first_long_score",
                  "second_long_score",
                  "novelty",
                ],
                properties: {
                  clarity: { type: "integer", minimum: 0, maximum: 5 },
                  specificity: { type: "integer", minimum: 0, maximum: 5 },
                  first_long_score: { type: "integer", minimum: 0, maximum: 5 },
                  second_long_score: { type: "integer", minimum: 0, maximum: 5 },
                  novelty: { type: "integer", minimum: 0, maximum: 5 },
                },
              },
              total: { type: "integer", minimum: 0, maximum: 25 },
            },
          },
        },
      },
    };
    const r = await provider.generate({ user: "Five ideas", jsonSchema: schema });
    const parsed = JSON.parse(r.text);
    expect(parsed).not.toBeNull();
    expect(Array.isArray(parsed.candidates)).toBe(true);
    expect(parsed.candidates.length).toBeGreaterThanOrEqual(5);
    expect(parsed.candidates.length).toBeLessThanOrEqual(8);
    for (const c of parsed.candidates) {
      expect(typeof c.title).toBe("string");
      expect(c.title.length).toBeGreaterThanOrEqual(8);
      expect(typeof c.rationale).toBe("string");
      expect(typeof c.scores).toBe("object");
      expect(c.scores).not.toBeNull();
      // All five score fields must be present and integers in [0, 5].
      for (const k of [
        "clarity",
        "specificity",
        "first_long_score",
        "second_long_score",
        "novelty",
      ]) {
        expect(Number.isInteger(c.scores[k])).toBe(true);
        expect(c.scores[k]).toBeGreaterThanOrEqual(0);
        expect(c.scores[k]).toBeLessThanOrEqual(5);
      }
      expect(Number.isInteger(c.total)).toBe(true);
    }
  });
});
