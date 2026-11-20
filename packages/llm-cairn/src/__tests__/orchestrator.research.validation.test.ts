import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider, WebSearchResponse } from "../types.js";

function makeProviderReturning(sequence: string[]): LLMProvider {
  let i = 0;
  return {
    name: "anthropic" as any,
    generate: vi.fn(async () => ({ text: "{}" })),
    supportsWebSearch: () => true,
    webSearch: vi.fn(async (): Promise<WebSearchResponse> => {
      const text = sequence[Math.min(i, sequence.length - 1)];
      i++;
      return {
        text,
        usage: { inputTokens: 1, outputTokens: 1 },
        model: "anthropic-test",
        sources: [],
        searchCallsUsed: 1,
      };
    }),
  };
}

const SCHEMA = {
  type: "object",
  required: ["title"],
  properties: { title: { type: "string", minLength: 3 } },
};

describe("Orchestrator.research() — validation retry", () => {
  it("retries with strict-suffix when first attempt returns invalid JSON, succeeds on second", async () => {
    const p = makeProviderReturning(["not json at all", JSON.stringify({ title: "okay" })]);
    const o = new Orchestrator({ providers: { anthropic: p }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "g", jsonSchema: SCHEMA, mode: "claude_only" });
    expect(r.attemptCount).toBe(2);
    expect((r.data as any).title).toBe("okay");
    expect(p.webSearch).toHaveBeenCalledTimes(2);
  });

  it("throws JSON_VALIDATION_FAILED when both attempts return invalid JSON", async () => {
    const p = makeProviderReturning(["bad 1", "bad 2"]);
    const o = new Orchestrator({ providers: { anthropic: p }, defaultTimeoutMs: 5000 });
    await expect(
      o.research({ goal: "g", jsonSchema: SCHEMA, mode: "claude_only" })
    ).rejects.toMatchObject({ code: "JSON_VALIDATION_FAILED" });
  });

  it("retries on schema validation failure (valid JSON, wrong shape)", async () => {
    const p = makeProviderReturning([
      JSON.stringify({ wrongField: 1 }),
      JSON.stringify({ title: "good" }),
    ]);
    const o = new Orchestrator({ providers: { anthropic: p }, defaultTimeoutMs: 5000 });
    const r = await o.research({ goal: "g", jsonSchema: SCHEMA, mode: "claude_only" });
    expect(r.attemptCount).toBe(2);
    expect((r.data as any).title).toBe("good");
  });
});
