import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider } from "../types.js";

function makeProvider(name: string, response: { text: string; failOnce?: boolean }): LLMProvider {
  let calls = 0;
  return {
    name: name as any,
    generate: vi.fn(async () => {
      calls++;
      if (response.failOnce && calls === 1) throw new Error(`${name} simulated failure`);
      return { text: response.text, model: `${name}-test`, usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    supportsWebSearch: () => false,
    webSearch: async (_req: any) => { throw new Error("not implemented"); },
  };
}

describe("Orchestrator — modes", () => {
  it("mode=mock uses MockProvider regardless of other config", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const gemini = makeProvider("gemini", { text: "GEMINI_OUT" });
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ system: "", user: "hi", mode: "mock" });
    expect(r.text).toBe("MOCK_OUT");
    expect(r.providerUsed).toBe("mock");
    expect(r.fallbackOccurred).toBe(false);
    expect(r.attemptCount).toBe(1);
  });

  it("mode=claude_only uses Anthropic, no fallback even on error", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "x", failOnce: true });
    const gemini = makeProvider("gemini", { text: "GEMINI_OUT" });
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ system: "", user: "hi", mode: "claude_only" })).rejects.toThrow();
  });

  it("mode=gemini_only uses Gemini, no fallback even on error", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const gemini = makeProvider("gemini", { text: "x", failOnce: true });
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ system: "", user: "hi", mode: "gemini_only" })).rejects.toThrow();
  });

  it("mode=openai_only uses OpenAI, no fallback even on error", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const openai = makeProvider("openai", { text: "x", failOnce: true });
    const o = new Orchestrator({ providers: { mock, openai }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ system: "", user: "hi", mode: "openai_only" })).rejects.toThrow();
  });

  it("mode=openai_only succeeds when OpenAI configured", async () => {
    const openai = makeProvider("openai", { text: "OPENAI_OUT" });
    const o = new Orchestrator({ providers: { mock: makeProvider("mock", { text: "M" }), openai }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ system: "", user: "hi", mode: "openai_only" });
    expect(r.providerUsed).toBe("openai");
    expect(r.text).toBe("OPENAI_OUT");
    expect(r.fallbackOccurred).toBe(false);
  });

  it("mode=auto, both succeed → uses Gemini, no fallback", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const gemini = makeProvider("gemini", { text: "GEMINI_OUT" });
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ system: "", user: "hi", mode: "auto" });
    expect(r.providerUsed).toBe("gemini");
    expect(r.fallbackOccurred).toBe(false);
  });

  it("mode=auto, Gemini fails once → falls back to Claude", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const gemini = makeProvider("gemini", { text: "x", failOnce: true });
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ system: "", user: "hi", mode: "auto" });
    expect(r.providerUsed).toBe("anthropic");
    expect(r.text).toBe("CLAUDE_OUT");
    expect(r.fallbackOccurred).toBe(true);
  });

  it("mode=auto, both fail → throws OrchestratorError with attempts", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude: LLMProvider = {
      name: "anthropic",
      generate: vi.fn(async () => { throw new Error("claude down"); }),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const gemini: LLMProvider = {
      name: "gemini",
      generate: vi.fn(async () => { throw new Error("gemini down"); }),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const o = new Orchestrator({ providers: { mock, anthropic: claude, gemini }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ system: "", user: "hi", mode: "auto" })).rejects.toMatchObject({
      code: "ALL_PROVIDERS_FAILED",
    });
  });

  it("mode=auto with only one provider configured falls back gracefully (only-anthropic)", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const o = new Orchestrator({ providers: { mock, anthropic: claude }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ system: "", user: "hi", mode: "auto" });
    expect(r.providerUsed).toBe("anthropic");
    expect(r.fallbackOccurred).toBe(false);
  });

  it("mode requires unconfigured provider → throws PROVIDER_NOT_CONFIGURED", async () => {
    const mock = makeProvider("mock", { text: "MOCK_OUT" });
    const o = new Orchestrator({ providers: { mock }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ system: "", user: "hi", mode: "claude_only" })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
    });
    await expect(o.complete({ system: "", user: "hi", mode: "openai_only" })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
    });
  });

  it("mode=auto ignores OpenAI even when configured", async () => {
    const openai = makeProvider("openai", { text: "OPENAI_OUT" });
    const gemini = makeProvider("gemini", { text: "GEMINI_OUT" });
    const claude = makeProvider("anthropic", { text: "CLAUDE_OUT" });
    const o = new Orchestrator({
      providers: { mock: makeProvider("mock", { text: "M" }), openai, gemini, anthropic: claude },
      defaultTimeoutMs: 5000,
    });
    const r = await o.complete({ system: "", user: "hi", mode: "auto" });
    expect(r.providerUsed).toBe("gemini");
  });

  it("forwards req.model to the provider.generate call", async () => {
    const spy = vi.fn(async () => ({ text: "ok", model: "m", usage: { inputTokens: 1, outputTokens: 1 } }));
    const claude: LLMProvider = {
      name: "anthropic",
      generate: spy,
      supportsWebSearch: () => false,
      webSearch: async () => { throw new Error("nope"); },
    };
    const o = new Orchestrator({ providers: { anthropic: claude }, defaultTimeoutMs: 5000 });
    await o.complete({ user: "hi", mode: "claude_only", model: "claude-x" });
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-x" }));
  });
});
