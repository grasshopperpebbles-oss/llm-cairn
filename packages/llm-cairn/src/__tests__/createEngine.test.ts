import { describe, it, expect } from "vitest";
import { createEngine } from "../createEngine.js";

describe("createEngine()", () => {
  it("returns an object with complete(), research(), and stream() methods", () => {
    const engine = createEngine({ keys: {} });
    expect(typeof engine.complete).toBe("function");
    expect(typeof engine.research).toBe("function");
    expect(typeof engine.stream).toBe("function");
  });

  it("complete(mode='mock') works without any API keys", async () => {
    const engine = createEngine({ keys: {} });
    const r = await engine.complete({ user: "hello", mode: "mock" });
    expect(r.providerUsed).toBe("mock");
  });

  it("stream(mode='mock') works without any API keys", async () => {
    const engine = createEngine({ keys: {} });
    const events = [];
    for await (const event of engine.stream({ user: "hello", mode: "mock" })) {
      events.push(event);
    }
    expect(events[0]).toMatchObject({ type: "response.start", provider: "mock" });
    expect(events.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("research(mode='mock') works without any API keys", async () => {
    const engine = createEngine({ keys: {} });
    const r = await engine.research({
      goal: "anything",
      jsonSchema: { type: "object", required: ["x"], properties: { x: { type: "string" } } },
      mode: "mock",
    });
    expect(r.providerUsed).toBe("mock");
    expect(r.sources.length).toBeGreaterThanOrEqual(1);
  });

  it("complete(mode='claude_only') throws PROVIDER_NOT_CONFIGURED when no key supplied", async () => {
    const engine = createEngine({ keys: {} });
    await expect(
      engine.complete({ user: "hi", mode: "claude_only" })
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
  });

  it("respects defaultTimeoutMs option", async () => {
    const engine = createEngine({ keys: {}, defaultTimeoutMs: 1000 });
    const r = await engine.complete({ user: "hi", mode: "mock" });
    expect(r.providerUsed).toBe("mock");
  });
});
