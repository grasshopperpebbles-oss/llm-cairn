import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider, WebSearchResponse } from "../types.js";

function makeProvider(name: string, opts: { supports?: boolean; resp?: WebSearchResponse; throwErr?: Error } = {}): LLMProvider {
  return {
    name: name as any,
    generate: vi.fn(async () => ({ text: "{}", model: `${name}-test` })),
    supportsWebSearch: vi.fn(() => opts.supports ?? false),
    webSearch: vi.fn(async () => {
      if (opts.throwErr) throw opts.throwErr;
      return opts.resp ?? {
        text: '{"ok": true}',
        usage: { inputTokens: 5, outputTokens: 5 },
        model: `${name}-test`,
        sources: [
          { url: "https://example.com/a", title: "a", accessedAt: "2026-01-01T00:00:00.000Z" },
        ],
        searchCallsUsed: 1,
      };
    }),
  };
}

const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

describe("Orchestrator.research() — modes", () => {
  it("mode=mock dispatches to mock provider", async () => {
    const mock = makeProvider("mock", { supports: true });
    const o = new Orchestrator({ providers: { mock }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "test", jsonSchema: SCHEMA, mode: "mock" });
    expect(r.providerUsed).toBe("mock");
    expect(mock.webSearch).toHaveBeenCalledOnce();
  });

  it("mode=claude_only dispatches to anthropic", async () => {
    const claude = makeProvider("anthropic", { supports: true });
    const o = new Orchestrator({ providers: { anthropic: claude }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "test", jsonSchema: SCHEMA, mode: "claude_only" });
    expect(r.providerUsed).toBe("anthropic");
  });

  it("mode=gemini_only dispatches to gemini", async () => {
    const gemini = makeProvider("gemini", { supports: true });
    const o = new Orchestrator({ providers: { gemini }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "test", jsonSchema: SCHEMA, mode: "gemini_only" });
    expect(r.providerUsed).toBe("gemini");
  });

  it("mode=openai_only dispatches to openai", async () => {
    const openai = makeProvider("openai", { supports: true });
    const o = new Orchestrator({ providers: { openai }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "test", jsonSchema: SCHEMA, mode: "openai_only" });
    expect(r.providerUsed).toBe("openai");
  });

  it("mode=auto prefers gemini then falls back to anthropic on error", async () => {
    const gemini = makeProvider("gemini", { supports: true, throwErr: new Error("gemini down") });
    const claude = makeProvider("anthropic", { supports: true });
    const o = new Orchestrator({ providers: { gemini, anthropic: claude }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "test", jsonSchema: SCHEMA, mode: "auto" });
    expect(r.providerUsed).toBe("anthropic");
    expect(r.fallbackOccurred).toBe(true);
  });

  it("throws WEB_SEARCH_UNSUPPORTED when single-mode provider does not support it", async () => {
    const claude = makeProvider("anthropic", { supports: false });
    const o = new Orchestrator({ providers: { anthropic: claude }, defaultTimeoutMs: 5000 });
    await expect(
      o.research({ goal: "test", jsonSchema: SCHEMA, mode: "claude_only" })
    ).rejects.toMatchObject({ code: "WEB_SEARCH_UNSUPPORTED" });
  });

  it("throws PROVIDER_NOT_CONFIGURED for single-mode without provider registered", async () => {
    const o = new Orchestrator({ providers: {}, defaultTimeoutMs: 5000 });
    await expect(
      o.research({ goal: "test", jsonSchema: SCHEMA, mode: "claude_only" })
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
  });

  it("auto mode all-providers-fail throws ALL_PROVIDERS_FAILED", async () => {
    const gemini = makeProvider("gemini", { supports: true, throwErr: new Error("g") });
    const claude = makeProvider("anthropic", { supports: true, throwErr: new Error("a") });
    const o = new Orchestrator({ providers: { gemini, anthropic: claude }, defaultTimeoutMs: 5000 });
    await expect(
      o.research({ goal: "test", jsonSchema: SCHEMA, mode: "auto" })
    ).rejects.toMatchObject({ code: "ALL_PROVIDERS_FAILED" });
  });
});
