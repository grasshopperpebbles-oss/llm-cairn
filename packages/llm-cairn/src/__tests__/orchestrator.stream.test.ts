import { describe, expect, it } from "vitest";
import { MockProvider } from "@grasshopperpebbles/llm-cairn-provider-mock";
import { Orchestrator } from "../orchestrator.js";

async function collect(gen: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of gen) events.push(event);
  return events;
}

describe("Orchestrator.stream", () => {
  it("streams mock mode with start, deltas, usage, and completed", async () => {
    const orchestrator = new Orchestrator({
      providers: { mock: new MockProvider() as any },
      defaultTimeoutMs: 5_000,
    });

    const events = await collect(orchestrator.stream({ user: "hello", mode: "mock" }));

    expect(events[0]).toMatchObject({
      type: "response.start",
      provider: "mock",
      modelRef: "mock-1.0",
      providerModel: "mock-1.0",
    });
    expect(events.some((event: any) => event.type === "content.delta")).toBe(true);
    expect(events.some((event: any) => event.type === "usage")).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "response.completed",
      finishReason: "stop",
    });
  });

  it("fails before start when the selected provider cannot stream", async () => {
    const noStream = {
      name: "openai" as const,
      generate: async () => ({ text: "x" }),
      webSearch: async () => ({
        text: "",
        usage: null,
        model: undefined,
        sources: [],
        searchCallsUsed: 0,
      }),
      supportsWebSearch: () => false,
    };
    const orchestrator = new Orchestrator({
      providers: { openai: noStream },
      defaultTimeoutMs: 5_000,
    });

    await expect(
      collect(orchestrator.stream({ user: "hi", mode: "openai_only" }))
    ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
  });

  it("fails with PROVIDER_NOT_CONFIGURED when the selected provider is missing", async () => {
    const orchestrator = new Orchestrator({
      providers: {},
      defaultTimeoutMs: 5_000,
    });

    await expect(
      collect(orchestrator.stream({ user: "hi", mode: "openai_only" }))
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
  });

  it("validates jsonSchema before completed", async () => {
    const o = new Orchestrator({
      providers: { mock: new MockProvider() as any },
      defaultTimeoutMs: 5000,
    });
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const events = await collect(o.stream({ user: "hi", mode: "mock", jsonSchema: schema }));
    expect(events.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("emits response.error when streamed JSON fails schema validation", async () => {
    const provider = {
      name: "mock" as const,
      generate: async () => ({ text: "x" }),
      webSearch: async () => ({ text: "", usage: null, model: undefined, sources: [], searchCallsUsed: 0 }),
      supportsWebSearch: () => true,
      async *stream() {
        yield { type: "delta" as const, text: '{"b":"x"}' };
      },
    };
    const o = new Orchestrator({ providers: { mock: provider as any }, defaultTimeoutMs: 5000 });
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const events = await collect(o.stream({ user: "hi", mode: "mock", jsonSchema: schema }));
    expect(events.at(-1)).toMatchObject({
      type: "response.error",
      error: { code: "JSON_VALIDATION_FAILED" },
      partialOutput: true,
    });
    expect(events.some((event: any) => event.type === "response.completed")).toBe(false);
  });

  it("emits response.error with partialOutput after mid-stream provider throw", async () => {
    const provider = {
      name: "mock" as const,
      generate: async () => ({ text: "x" }),
      webSearch: async () => ({ text: "", usage: null, model: undefined, sources: [], searchCallsUsed: 0 }),
      supportsWebSearch: () => true,
      async *stream() {
        yield { type: "delta" as const, text: "hello" };
        throw new Error("boom");
      },
    };
    const o = new Orchestrator({ providers: { mock: provider as any }, defaultTimeoutMs: 5000 });
    const events = await collect(o.stream({ user: "hi", mode: "mock" }));
    expect(events.some((e: any) => e.type === "response.start")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "response.error", partialOutput: true });
  });

  it("honors abort after start", async () => {
    const ac = new AbortController();
    const provider = {
      name: "mock" as const,
      generate: async () => ({ text: "x" }),
      webSearch: async () => ({ text: "", usage: null, model: undefined, sources: [], searchCallsUsed: 0 }),
      supportsWebSearch: () => true,
      async *stream(req: { signal?: AbortSignal }) {
        yield { type: "delta" as const, text: "a" };
        ac.abort();
        if (req.signal?.aborted) return;
        yield { type: "delta" as const, text: "b" };
      },
    };
    const o = new Orchestrator({ providers: { mock: provider as any }, defaultTimeoutMs: 5000 });
    const events = await collect(o.stream({ user: "hi", mode: "mock" }, { signal: ac.signal }));
    expect(events[0]).toMatchObject({ type: "response.start" });
    expect(events.at(-1)).toMatchObject({ type: "response.completed", finishReason: "cancelled" });
  });

  it("rejects an already-aborted signal before yielding any events", async () => {
    const ac = new AbortController();
    ac.abort();
    const orchestrator = new Orchestrator({
      providers: { mock: new MockProvider() as any },
      defaultTimeoutMs: 5_000,
    });
    const stream = orchestrator.stream({ user: "hi", mode: "mock" }, { signal: ac.signal });

    await expect(stream.next()).rejects.toMatchObject({
      name: "OrchestratorError",
      code: "REQUEST_ABORTED",
    });
  });
});

describe("Orchestrator.streamingProviders", () => {
  // Derived, not declared. The capability route reports streaming from this, so a
  // provider that gains stream() is reported without anyone editing a list.
  const streaming = { name: "mock", generate: async () => ({ text: "" }), stream: async function* () {} } as any;
  const notStreaming = { name: "anthropic", generate: async () => ({ text: "" }) } as any;

  it("lists only configured providers that implement stream()", () => {
    const orchestrator = new Orchestrator({
      providers: { mock: streaming, anthropic: notStreaming },
      defaultTimeoutMs: 5_000,
    });
    expect(orchestrator.streamingProviders()).toEqual(["mock"]);
  });

  it("is empty when nothing configured can stream", () => {
    const orchestrator = new Orchestrator({
      providers: { anthropic: notStreaming },
      defaultTimeoutMs: 5_000,
    });
    expect(orchestrator.streamingProviders()).toEqual([]);
  });

  it("reports every streaming provider, not just the first", () => {
    const orchestrator = new Orchestrator({
      providers: { mock: streaming, openai: { ...streaming, name: "openai" }, anthropic: notStreaming },
      defaultTimeoutMs: 5_000,
    });
    expect(orchestrator.streamingProviders().sort()).toEqual(["mock", "openai"]);
  });
});
