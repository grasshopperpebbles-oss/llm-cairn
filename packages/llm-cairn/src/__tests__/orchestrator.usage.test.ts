import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider } from "../types.js";

describe("Orchestrator — usage tracking", () => {
  it("threads usage from provider into response", async () => {
    const p: LLMProvider = {
      name: "gemini",
      generate: vi.fn(async () => ({
        text: "hi",
        model: "g",
        usage: { inputTokens: 100, outputTokens: 200 },
      })),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ user: "x", mode: "gemini_only" });
    expect(r.usage).toEqual({ inputTokens: 100, outputTokens: 200 });
  });

  it("returns null usage when provider omits it", async () => {
    const p: LLMProvider = {
      name: "gemini",
      generate: vi.fn(async () => ({ text: "hi", model: "g" })),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ user: "x", mode: "gemini_only" });
    expect(r.usage).toBeNull();
  });

  it("attemptCount reflects retry; usage is from successful attempt", async () => {
    let i = 0;
    const p: LLMProvider = {
      name: "gemini",
      generate: vi.fn(async () => {
        i++;
        if (i === 1) return { text: "bad json", model: "g", usage: { inputTokens: 10, outputTokens: 5 } };
        return { text: `{"ok":true}`, model: "g", usage: { inputTokens: 50, outputTokens: 25 } };
      }),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    const r = await o.complete({ user: "x", mode: "gemini_only", jsonSchema: schema });
    expect(r.attemptCount).toBe(2);
    expect(r.usage).toEqual({ inputTokens: 50, outputTokens: 25 });
  });
});
