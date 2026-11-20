import { describe, it, expect, vi } from "vitest";
import { Orchestrator, OrchestratorError } from "../orchestrator.js";
import type { LLMProvider } from "../types.js";

function provider(name: string, responses: string[]): LLMProvider {
  let i = 0;
  return {
    name: name as any,
    generate: vi.fn(async () => {
      const text = responses[Math.min(i, responses.length - 1)];
      i++;
      return { text, model: `${name}-test`, usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    supportsWebSearch: () => false,
    webSearch: async (_req: any) => { throw new Error("not implemented"); },
  };
}

const schema = {
  type: "object",
  required: ["title"],
  properties: { title: { type: "string", minLength: 1 } },
};

describe("Orchestrator — JSON validation + retry", () => {
  it("returns canonical-formatted JSON on success", async () => {
    const o = new Orchestrator({
      providers: { gemini: provider("gemini", [`{"title":"hello"}`]) },
      defaultTimeoutMs: 5000,
    });
    const r = await o.complete({ user: "x", mode: "gemini_only", jsonSchema: schema });
    expect(r.text).toBe(JSON.stringify({ title: "hello" }, null, 2));
    expect(r.attemptCount).toBe(1);
  });

  it("retries once with strict suffix on malformed JSON, succeeds on retry", async () => {
    const p = provider("gemini", ["not json", `{"title":"world"}`]);
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ user: "x", mode: "gemini_only", jsonSchema: schema });
    expect(r.attemptCount).toBe(2);
    const parsed = JSON.parse(r.text);
    expect(parsed.title).toBe("world");
  });

  it("retries once on AJV failure, succeeds on retry", async () => {
    const p = provider("gemini", [`{"title":""}`, `{"title":"valid"}`]);
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ user: "x", mode: "gemini_only", jsonSchema: schema });
    expect(r.attemptCount).toBe(2);
  });

  it("after retry still failing → JSON_VALIDATION_FAILED in single-provider mode", async () => {
    const p = provider("gemini", ["bad", "still bad"]);
    const o = new Orchestrator({ providers: { gemini: p }, defaultTimeoutMs: 5000 });
    await expect(
      o.complete({ user: "x", mode: "gemini_only", jsonSchema: schema })
    ).rejects.toMatchObject({ code: "JSON_VALIDATION_FAILED" });
  });

  it("parses JSON wrapped in prose on first attempt", async () => {
    const p = provider("anthropic", ['Here is the JSON:\n{"title":"wrapped"}']);
    const o = new Orchestrator({ providers: { anthropic: p }, defaultTimeoutMs: 5000 });
    const r = await o.complete({ user: "x", mode: "claude_only", jsonSchema: schema });
    expect(JSON.parse(r.text).title).toBe("wrapped");
    expect(r.attemptCount).toBe(1);
  });

  it("JSON_VALIDATION_FAILED includes failureKind and responsePreview", async () => {
    const p = provider("anthropic", ["Sure, I can help!", "Still prose only."]);
    const o = new Orchestrator({ providers: { anthropic: p }, defaultTimeoutMs: 5000 });
    await expect(
      o.complete({ user: "x", mode: "claude_only", jsonSchema: schema })
    ).rejects.toMatchObject({
      code: "JSON_VALIDATION_FAILED",
      details: expect.objectContaining({
        failureKind: "NON_JSON_TEXT",
        responsePreview: expect.any(String),
        providerUsed: "anthropic",
      }),
    });
  });

  it("auto mode: Gemini fails JSON validation twice → falls back to Claude", async () => {
    const gemini = provider("gemini", ["bad", "still bad"]);
    const claude = provider("anthropic", [`{"title":"backup"}`]);
    const o = new Orchestrator({
      providers: { gemini, anthropic: claude },
      defaultTimeoutMs: 5000,
    });
    const r = await o.complete({ user: "x", mode: "auto", jsonSchema: schema });
    expect(r.providerUsed).toBe("anthropic");
    expect(r.fallbackOccurred).toBe(true);
    expect(JSON.parse(r.text).title).toBe("backup");
  });
});
