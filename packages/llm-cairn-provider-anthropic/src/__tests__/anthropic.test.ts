import { describe, it, expect, vi, beforeEach } from "vitest";
import { AnthropicProvider } from "../index.js";

const create = vi.hoisted(() => vi.fn());

vi.mock("@anthropic-ai/sdk", () => {
  return {
    default: class FakeAnthropic {
      messages = { create };
    },
  };
});

beforeEach(() => {
  create.mockReset();
  create.mockResolvedValue({
    content: [{ type: "text", text: "Hello world" }],
    model: "claude-sonnet-4-6",
    usage: { input_tokens: 17, output_tokens: 23 },
  });
});

describe("AnthropicProvider", () => {
  it("returns LLMResponse with usage extracted from SDK response", async () => {
    const provider = new AnthropicProvider({ apiKey: "test-key" });
    const r = await provider.generate({ user: "Hi" });
    expect(r.text).toBe("Hello world");
    expect(r.model).toBe("claude-sonnet-4-6");
    expect(r.usage).toEqual({ inputTokens: 17, outputTokens: 23 });
  });

  it("sends no temperature to Claude 5 models, which refuse it with a 400 (live 2026-10-19)", async () => {
    const provider = new AnthropicProvider({ apiKey: "k" });
    await provider.generate({ user: "Hi", model: "claude-sonnet-5-5", temperature: 0.8 });
    expect(create.mock.calls[0][0]).not.toHaveProperty("temperature");
    await provider.generate({ user: "Hi", model: "claude-opus-5-5" });
    expect(create.mock.calls[1][0]).not.toHaveProperty("temperature");
  });

  it("still sends temperature to earlier models (default 0.2)", async () => {
    const provider = new AnthropicProvider({ apiKey: "k" });
    await provider.generate({ user: "Hi", model: "claude-haiku-4-5", temperature: 0.8 });
    expect(create.mock.calls[0][0].temperature).toBe(0.8);
    await provider.generate({ user: "Hi", model: "claude-sonnet-4-6" });
    expect(create.mock.calls[1][0].temperature).toBe(0.2);
  });

  it("name is 'anthropic'", () => {
    const provider = new AnthropicProvider({ apiKey: "test-key" });
    expect(provider.name).toBe("anthropic");
  });

  it("passes messages through, images as image blocks", async () => {
    const provider = new AnthropicProvider({ apiKey: "k" });
    await provider.generate({
      user: "ignored",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
        { role: "user", content: [{ type: "image", mediaType: "image/jpeg", data: "AAAA" }, { type: "text", text: "c" }] },
      ],
    });
    expect(create.mock.calls[0][0].messages).toEqual([
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
        { type: "text", text: "c" },
      ] },
    ]);
  });

  it("appends the JSON schema to the last user message", async () => {
    const provider = new AnthropicProvider({ apiKey: "k" });
    await provider.generate({ user: "x", jsonSchema: { type: "object" }, messages: [{ role: "user", content: [{ type: "text", text: "c" }] }] });
    const last = create.mock.calls[0][0].messages.at(-1);
    expect(last.content.at(-1)).toEqual({ type: "text", text: expect.stringContaining("JSON schema (conform exactly)") });
  });

  it("without messages, sends user as before", async () => {
    await new AnthropicProvider({ apiKey: "k" }).generate({ user: "Hi" });
    expect(create.mock.calls[0][0].messages).toEqual([{ role: "user", content: "Hi" }]);
  });
});
