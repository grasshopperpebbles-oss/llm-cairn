import { describe, it, expect, vi } from "vitest";
import { OpenAIProvider } from "../index.js";

// Shared mock for the responses.create function so tests can override it.
const mockCreate = vi.fn();

// Mock the openai package — we mock the Responses API (client.responses.create)
// which is what OpenAIProvider uses internally.
vi.mock("openai", () => {
  return {
    default: class FakeOpenAI {
      responses = { create: mockCreate };
    },
  };
});

describe("OpenAIProvider", () => {
  it("returns LLMResponse with usage extracted from completion response", async () => {
    mockCreate.mockResolvedValueOnce({
      output: [{ content: [{ type: "output_text", text: "Hello world" }] }],
      model: "gpt-4.1-mini",
      usage: { input_tokens: 11, output_tokens: 22 },
    });
    const provider = new OpenAIProvider({ apiKey: "test-key" });
    const r = await provider.generate({ user: "Hi" });
    expect(r.text).toBe("Hello world");
    expect(r.model).toBe("gpt-4.1-mini");
    expect(r.usage).toEqual({ inputTokens: 11, outputTokens: 22 });
  });

  it("returns undefined usage when completion response omits usage", async () => {
    mockCreate.mockResolvedValueOnce({
      output: [{ content: [{ type: "output_text", text: "Hello world" }] }],
      model: "gpt-4.1-mini",
      // no usage field
    });
    const provider = new OpenAIProvider({ apiKey: "test-key" });
    const r = await provider.generate({ user: "Hi" });
    expect(r.usage).toBeUndefined();
  });

  it("name is 'openai'", () => {
    const provider = new OpenAIProvider({ apiKey: "test-key" });
    expect(provider.name).toBe("openai");
  });

  it("uses req.model when provided, overriding the constructor default", async () => {
    mockCreate.mockResolvedValueOnce({
      output: [{ content: [{ type: "output_text", text: "ok" }] }],
      model: "grok-4",
    });
    const provider = new OpenAIProvider({ apiKey: "test-key", model: "gpt-4.1-mini" });
    await provider.generate({ user: "Hi", model: "some-other-model" });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ model: "some-other-model" })
    );
  });
});
