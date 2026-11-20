import { describe, it, expect, vi } from "vitest";
import { OpenAIProvider } from "../index.js";
import type { ProviderStreamChunk } from "@grasshopperpebbles/llm-cairn";

const mockCreate = vi.fn();

vi.mock("openai", () => {
  return {
    default: class FakeOpenAI {
      responses = { create: mockCreate };
    },
  };
});

/** The Responses API streams typed events; the SDK does the SSE parsing. */
async function* events(...evs: unknown[]): AsyncIterable<unknown> {
  for (const e of evs) yield e;
}

async function collect(it: AsyncIterable<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const out: ProviderStreamChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe("OpenAIProvider.stream", () => {
  it("maps response.output_text.delta events to delta chunks, in order", async () => {
    mockCreate.mockResolvedValueOnce(
      events(
        { type: "response.output_text.delta", delta: "Hel" },
        { type: "response.output_text.delta", delta: "lo" },
      ),
    );
    const p = new OpenAIProvider({ apiKey: "k" });
    expect(await collect(p.stream!({ user: "hi" }))).toEqual([
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
    ]);
  });

  it("requests stream: true from the Responses API", async () => {
    mockCreate.mockResolvedValueOnce(events({ type: "response.output_text.delta", delta: "x" }));
    const p = new OpenAIProvider({ apiKey: "k" });
    await collect(p.stream!({ user: "hi" }));
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ stream: true });
  });

  it("emits usage from the terminal response.completed event", async () => {
    mockCreate.mockResolvedValueOnce(
      events(
        { type: "response.output_text.delta", delta: "hi" },
        { type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 9 } } },
      ),
    );
    const p = new OpenAIProvider({ apiKey: "k" });
    expect(await collect(p.stream!({ user: "hi" }))).toContainEqual({
      type: "usage",
      usage: { inputTokens: 5, outputTokens: 9 },
    });
  });

  it("ignores event types it does not map", async () => {
    mockCreate.mockResolvedValueOnce(
      events(
        { type: "response.created", response: {} },
        { type: "response.in_progress" },
        { type: "response.output_text.delta", delta: "hi" },
        { type: "response.output_text.done", text: "hi" },
      ),
    );
    const p = new OpenAIProvider({ apiKey: "k" });
    expect(await collect(p.stream!({ user: "hi" }))).toEqual([{ type: "delta", text: "hi" }]);
  });

  it("skips empty deltas rather than yielding empty text", async () => {
    mockCreate.mockResolvedValueOnce(
      events(
        { type: "response.output_text.delta", delta: "" },
        { type: "response.output_text.delta", delta: "hi" },
      ),
    );
    const p = new OpenAIProvider({ apiKey: "k" });
    expect(await collect(p.stream!({ user: "hi" }))).toEqual([{ type: "delta", text: "hi" }]);
  });

  it("stops yielding once the caller's signal aborts", async () => {
    mockCreate.mockResolvedValueOnce(
      events(
        { type: "response.output_text.delta", delta: "a" },
        { type: "response.output_text.delta", delta: "b" },
        { type: "response.output_text.delta", delta: "c" },
      ),
    );
    const controller = new AbortController();
    const p = new OpenAIProvider({ apiKey: "k" });
    const out: ProviderStreamChunk[] = [];
    for await (const c of p.stream!({ user: "hi", signal: controller.signal })) {
      out.push(c);
      controller.abort();
    }
    expect(out).toEqual([{ type: "delta", text: "a" }]);
  });

  it("propagates an upstream failure", async () => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }));
    const p = new OpenAIProvider({ apiKey: "k" });
    await expect(collect(p.stream!({ user: "hi" }))).rejects.toThrow(/rate limited/);
  });
});
