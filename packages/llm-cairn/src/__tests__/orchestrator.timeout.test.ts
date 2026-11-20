import { describe, it, expect, vi } from "vitest";
import { Orchestrator } from "../orchestrator.js";
import type { LLMProvider, ProviderName } from "../types.js";
import type { ModelRegistry } from "../router/index.js";

/** Cold-start budget the openai-compatible provider already uses. Local calls need it. */
const LOCAL_COLD_START_MS = 120_000;

function localRegistry(provider: "ollama" | "openai-compatible", webSearch = false): ModelRegistry {
  return [
    {
      id: "local",
      provider,
      modelId: "local-model",
      location: "local",
      tiers: { cost: "cheap", latency: "medium", quality: "strong" },
      capabilities: {},
      supportsWebSearch: webSearch,
      source: "test",
      sourcedAt: "2026-11-12",
    },
  ];
}

function recordingProvider(name: ProviderName, delayMs = 0): LLMProvider {
  return {
    name,
    generate: vi.fn(async () => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return { text: "done", model: name, usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    stream: vi.fn(async function* () {
      yield { type: "delta" as const, text: "done" };
    }),
    supportsWebSearch: () => true,
    webSearch: vi.fn(async () => ({
      text: '{"ok":true}',
      model: name,
      usage: { inputTokens: 1, outputTokens: 1 },
      sources: [{ url: "https://example.test", title: "t", accessedAt: "2026-11-12T00:00:00.000Z" }],
      searchCallsUsed: 1,
    })),
  };
}

function seenTimeout(fn: unknown): number | undefined {
  const call = (fn as { mock: { calls: Array<[{ timeoutMs?: number }]> } }).mock.calls[0];
  return call?.[0]?.timeoutMs;
}

function slowProvider(name: string, delayMs: number): LLMProvider {
  return {
    name: name as any,
    generate: vi.fn(async () => {
      await new Promise((r) => setTimeout(r, delayMs));
      return { text: "done", model: `${name}-test`, usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    supportsWebSearch: () => false,
    webSearch: async (_req: any) => { throw new Error("not implemented"); },
  };
}

describe("Orchestrator — timeouts", () => {
  it("returns TIMEOUT when provider exceeds timeoutMs", async () => {
    const slow = slowProvider("gemini", 200);
    const o = new Orchestrator({ providers: { gemini: slow }, defaultTimeoutMs: 5000 });
    await expect(
      o.complete({ user: "x", mode: "gemini_only", timeoutMs: 50 })
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("uses defaultTimeoutMs when timeoutMs not provided", async () => {
    const slow = slowProvider("gemini", 200);
    const o = new Orchestrator({ providers: { gemini: slow }, defaultTimeoutMs: 50 });
    await expect(o.complete({ user: "x", mode: "gemini_only" })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("auto-mode timeout on Gemini → falls back to Claude", async () => {
    const slowGemini = slowProvider("gemini", 200);
    const fastClaude: LLMProvider = {
      name: "anthropic",
      generate: vi.fn(async () => ({ text: "claude-out", model: "claude", usage: { inputTokens: 1, outputTokens: 1 } })),
      supportsWebSearch: () => false,
      webSearch: async (_req: any) => { throw new Error("not implemented"); },
    };
    const o = new Orchestrator({
      providers: { gemini: slowGemini, anthropic: fastClaude },
      defaultTimeoutMs: 5000,
    });
    const r = await o.complete({ user: "x", mode: "auto", timeoutMs: 50 });
    expect(r.providerUsed).toBe("anthropic");
    expect(r.fallbackOccurred).toBe(true);
  });
});

describe("Orchestrator — local cold-start timeout", () => {
  it.each(["openai-compatible", "ollama"] as const)(
    "gives %s 120s when the request sets no timeout",
    async (provider) => {
      const local = recordingProvider(provider);
      const o = new Orchestrator({
        providers: { [provider]: local },
        defaultTimeoutMs: 30_000,
        registry: localRegistry(provider),
      });
      await o.complete({ user: "x", mode: "router", task: "general", policy: "local_first" });
      expect(seenTimeout(local.generate)).toBe(LOCAL_COLD_START_MS);
    }
  );

  it("lets a local call finish when it outlasts the cloud default", async () => {
    const local = recordingProvider("openai-compatible", 80);
    const o = new Orchestrator({
      providers: { "openai-compatible": local },
      defaultTimeoutMs: 50,
      registry: localRegistry("openai-compatible"),
    });
    const r = await o.complete({ user: "x", mode: "router", task: "general", policy: "local_first" });
    expect(r.providerUsed).toBe("openai-compatible");
    expect(r.text).toBe("done");
  });

  it("keeps an operator default that is already longer than 120s", async () => {
    const local = recordingProvider("ollama");
    const o = new Orchestrator({
      providers: { ollama: local },
      defaultTimeoutMs: 180_000,
      registry: localRegistry("ollama"),
    });
    await o.complete({ user: "x", mode: "router", task: "general", policy: "local_first" });
    expect(seenTimeout(local.generate)).toBe(180_000);
  });

  it("still honours an explicit timeoutMs on a local provider", async () => {
    const local = recordingProvider("openai-compatible", 80);
    const o = new Orchestrator({
      providers: { "openai-compatible": local },
      defaultTimeoutMs: 30_000,
      registry: localRegistry("openai-compatible"),
    });
    await expect(
      o.complete({ user: "x", mode: "router", task: "general", policy: "local_first", timeoutMs: 40 })
    ).rejects.toMatchObject({
      code: "ALL_PROVIDERS_FAILED",
      details: { attempts: [{ error: "Timed out after 40ms" }] },
    });
    expect(seenTimeout(local.generate)).toBe(40);
  });

  it("passes the local budget through on stream and research", async () => {
    const local = recordingProvider("openai-compatible");
    const o = new Orchestrator({
      providers: { "openai-compatible": local },
      defaultTimeoutMs: 30_000,
      registry: localRegistry("openai-compatible", true),
    });
    const events: unknown[] = [];
    for await (const event of o.stream({ user: "x", mode: "router", task: "general", policy: "local_first" })) {
      events.push(event);
    }
    expect(events.some((event: any) => event.type === "content.delta")).toBe(true);
    expect(seenTimeout(local.stream)).toBe(LOCAL_COLD_START_MS);

    await o.research({
      goal: "x",
      jsonSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      mode: "router",
      task: "general",
      policy: "local_first",
    });
    expect(seenTimeout(local.webSearch)).toBe(LOCAL_COLD_START_MS);
  });
});
