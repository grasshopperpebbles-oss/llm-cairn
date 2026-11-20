import { describe, it, expect } from "vitest";
import { supportsStream, type StreamEvent } from "../streaming/types.js";
import type { LLMProvider } from "../types.js";

describe("streaming types", () => {
  it("supportsStream is true only when stream is a function", () => {
    const bare = { name: "mock", generate: async () => ({ text: "" }), webSearch: async () => ({ text: "", usage: null, model: undefined, sources: [], searchCallsUsed: 0 }), supportsWebSearch: () => false } as LLMProvider;
    expect(supportsStream(bare)).toBe(false);
    const withStream = { ...bare, stream: async function* () { yield { type: "delta" as const, text: "x" }; } };
    expect(supportsStream(withStream)).toBe(true);
  });

  it("StreamEvent start carries identity fields", () => {
    const ev: StreamEvent = {
      type: "response.start",
      requestId: "req_1",
      provider: "mock",
      modelRef: "mock-1.0",
      providerModel: "mock-1.0",
    };
    expect(ev.type).toBe("response.start");
  });
});
