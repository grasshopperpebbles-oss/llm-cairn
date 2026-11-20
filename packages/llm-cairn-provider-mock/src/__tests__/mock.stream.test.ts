import { describe, it, expect } from "vitest";
import { MockProvider } from "../index.js";

describe("MockProvider.stream", () => {
  it("yields delta chunks that concatenate to generate() text", async () => {
    const p = new MockProvider();
    const req = { user: "hello streaming world" };
    const full = await p.generate(req);
    const chunks: string[] = [];
    let usageChunk: { inputTokens?: number; outputTokens?: number } | undefined;
    for await (const c of p.stream(req)) {
      if (c.type === "delta") chunks.push(c.text);
      if (c.type === "usage") usageChunk = c.usage;
    }
    expect(chunks.join("")).toBe(full.text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(usageChunk).toEqual(full.usage);
  });

  it("stops when AbortSignal aborts", async () => {
    const p = new MockProvider();
    const ac = new AbortController();
    const req = { user: "x".repeat(200), signal: ac.signal };
    const full = (await p.generate({ user: req.user })).text;
    const deltas: string[] = [];
    for await (const c of p.stream(req)) {
      if (c.type === "delta") {
        deltas.push(c.text);
        ac.abort();
      }
    }
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.join("")).not.toBe(full);
    expect(deltas.join("").length).toBeLessThan(full.length);
  });
});
