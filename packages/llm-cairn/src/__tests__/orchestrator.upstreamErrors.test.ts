import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider, WebSearchResponse } from "../types.js";

const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

function provider(opts: {
  name?: "anthropic" | "gemini" | "openai";
  throwOnGenerate?: unknown;
  throwOnSearch?: unknown;
  searchResp?: WebSearchResponse;
}): LLMProvider {
  return {
    name: (opts.name ?? "anthropic") as any,
    generate: vi.fn(async () => {
      if (opts.throwOnGenerate !== undefined) throw opts.throwOnGenerate;
      return { text: '{"ok": true}', model: "test" };
    }),
    supportsWebSearch: () => true,
    webSearch: vi.fn(async (): Promise<WebSearchResponse> => {
      if (opts.throwOnSearch !== undefined) throw opts.throwOnSearch;
      return (
        opts.searchResp ?? {
          text: '{"ok": true}',
          usage: { inputTokens: 1, outputTokens: 1 },
          model: "test",
          sources: [{ url: "https://example.com", title: "ex", accessedAt: "2026-01-01T00:00:00.000Z" }],
          searchCallsUsed: 1,
        }
      );
    }),
  };
}

describe("Orchestrator upstream error mapping", () => {
  describe("UPSTREAM_REJECTED", () => {
    it("maps an Anthropic 400 (an image it cannot process) to UPSTREAM_REJECTED, not an unmapped 500", async () => {
      const err: any = new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}');
      err.status = 400;
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toMatchObject({
        code: "UPSTREAM_REJECTED",
        details: expect.objectContaining({ provider: "anthropic", upstreamStatus: 400, upstreamMessage: expect.stringContaining("Could not process image") }),
      });
    });

    it("maps 413 and 422 the same way; leaves 401 (a bad key, the engine's problem) unmapped", async () => {
      for (const status of [413, 422]) {
        const err: any = new Error("rejected");
        err.status = status;
        const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
        await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toMatchObject({ code: "UPSTREAM_REJECTED" });
      }
      const bad: any = new Error("invalid x-api-key");
      bad.status = 401;
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: bad }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.not.toMatchObject({ code: "UPSTREAM_REJECTED" });
    });
  });

  describe("UPSTREAM_OVERLOADED", () => {
    it("maps Anthropic-style 529 error from generate()", async () => {
      const err: any = new Error('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}');
      err.status = 529;
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toMatchObject({
        code: "UPSTREAM_OVERLOADED",
        details: expect.objectContaining({ provider: "anthropic", upstreamStatus: 529 }),
      });
    });

    it("maps OpenAI-style 503 error from webSearch()", async () => {
      const err: any = new Error("Service Unavailable");
      err.status = 503;
      const o = new Orchestrator({ providers: { openai: provider({ name: "openai", throwOnSearch: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.research({ goal: "g", jsonSchema: SCHEMA, mode: "openai_only" })).rejects.toMatchObject({
        code: "UPSTREAM_OVERLOADED",
      });
    });

    it("maps Gemini-style RESOURCE_EXHAUSTED message (no numeric status)", async () => {
      const err = new Error("[GoogleGenerativeAI Error]: Error fetching from model: RESOURCE_EXHAUSTED");
      const o = new Orchestrator({ providers: { gemini: provider({ name: "gemini", throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "gemini_only" })).rejects.toMatchObject({
        code: "UPSTREAM_OVERLOADED",
      });
    });
  });

  describe("UPSTREAM_RATE_LIMITED", () => {
    it("maps 429 status from generate()", async () => {
      const err: any = new Error("Too Many Requests");
      err.status = 429;
      const o = new Orchestrator({ providers: { openai: provider({ name: "openai", throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "openai_only" })).rejects.toMatchObject({
        code: "UPSTREAM_RATE_LIMITED",
      });
    });

    it("maps rate_limit_exceeded code from webSearch()", async () => {
      const err: any = new Error("rate limit exceeded");
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnSearch: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.research({ goal: "g", jsonSchema: SCHEMA, mode: "claude_only" })).rejects.toMatchObject({
        code: "UPSTREAM_RATE_LIMITED",
      });
    });
  });

  describe("NO_SEARCH_PERFORMED", () => {
    it("rejects research result when searchCallsUsed===0 AND sources is empty", async () => {
      const ungrounded: WebSearchResponse = {
        text: '{"ok": true}',
        usage: { inputTokens: 5, outputTokens: 5 },
        model: "gemini-2.5-flash",
        sources: [],
        searchCallsUsed: 0,
      };
      const o = new Orchestrator({ providers: { gemini: provider({ name: "gemini", searchResp: ungrounded }) }, defaultTimeoutMs: 5000 });
      await expect(o.research({ goal: "g", jsonSchema: SCHEMA, mode: "gemini_only" })).rejects.toMatchObject({
        code: "NO_SEARCH_PERFORMED",
        details: expect.objectContaining({ provider: "gemini", searchCallsUsed: 0, sourcesCount: 0 }),
      });
    });

    it("allows research result when sources is empty but searchCallsUsed > 0", async () => {
      const searchedNoSources: WebSearchResponse = {
        text: '{"ok": true}',
        usage: null,
        model: "test",
        sources: [],
        searchCallsUsed: 2,
      };
      const o = new Orchestrator({ providers: { anthropic: provider({ searchResp: searchedNoSources }) }, defaultTimeoutMs: 5000 });
      const r = await o.research({ goal: "g", jsonSchema: SCHEMA, mode: "claude_only" });
      expect(r.searchCallsUsed).toBe(2);
      expect(r.sources).toEqual([]);
    });

    it("allows research result when searchCallsUsed===0 but sources exist (e.g. provider doesn't report counts)", async () => {
      const withSources: WebSearchResponse = {
        text: '{"ok": true}',
        usage: null,
        model: "test",
        sources: [{ url: "https://x.test", title: "x", accessedAt: "2026-01-01T00:00:00.000Z" }],
        searchCallsUsed: 0,
      };
      const o = new Orchestrator({ providers: { openai: provider({ name: "openai", searchResp: withSources }) }, defaultTimeoutMs: 5000 });
      const r = await o.research({ goal: "g", jsonSchema: SCHEMA, mode: "openai_only" });
      expect(r.sources).toHaveLength(1);
    });
  });

  it("does not map a non-upstream error (e.g. TypeError) — bubbles through", async () => {
    const err = new TypeError("something local broke");
    const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
    await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toThrow(/something local broke/);
  });

  describe("UPSTREAM_UNREACHABLE", () => {
    it("maps ECONNREFUSED (code) to UPSTREAM_UNREACHABLE", async () => {
      const err: any = new Error("connect ECONNREFUSED 127.0.0.1:11434");
      err.code = "ECONNREFUSED";
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toMatchObject({
        code: "UPSTREAM_UNREACHABLE",
      });
    });

    it("maps 'fetch failed' (undici) to UPSTREAM_UNREACHABLE", async () => {
      const err = new TypeError("fetch failed");
      const o = new Orchestrator({ providers: { anthropic: provider({ throwOnGenerate: err }) }, defaultTimeoutMs: 5000 });
      await expect(o.complete({ user: "hi", mode: "claude_only" })).rejects.toMatchObject({
        code: "UPSTREAM_UNREACHABLE",
      });
    });
  });
});
