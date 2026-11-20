import { describe, it, expect, vi } from "vitest";
import { GeminiProvider } from "../index.js";

const mockGenerateContent = vi.fn().mockResolvedValue({
  text: "Generated text",
  candidates: [{ content: { parts: [{ text: "Generated text" }] } }],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 34 },
});

vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: class FakeGenAI {
      models = {
        generateContent: mockGenerateContent,
      };
    },
  };
});

describe("GeminiProvider", () => {
  it("returns LLMResponse with usage extracted from usageMetadata", async () => {
    const provider = new GeminiProvider({ apiKey: "test-key" });
    const r = await provider.generate({ user: "Hi" });
    expect(r.text).toBe("Generated text");
    expect(r.usage).toEqual({ inputTokens: 12, outputTokens: 34 });
  });

  it("returns null usage when usageMetadata absent", async () => {
    mockGenerateContent.mockResolvedValueOnce({
      text: "Generated text",
      candidates: [{ content: { parts: [{ text: "Generated text" }] } }],
    });
    const provider = new GeminiProvider({ apiKey: "test-key" });
    const r = await provider.generate({ user: "Hi" });
    expect(r.usage).toBeUndefined();
  });

  // These pin the REQUEST shape. Every test above asserts on the mocked response,
  // which is why `generationConfig` (a field the SDK does not read) survived here
  // unnoticed: temperature and the JSON schema were being dropped on every call.
  it("sends generation options under `config`, never `generationConfig`", async () => {
    mockGenerateContent.mockClear();
    const provider = new GeminiProvider({ apiKey: "test-key" });
    await provider.generate({ user: "Hi", temperature: 0.7 });

    const [params] = mockGenerateContent.mock.calls.at(-1)!;
    expect(params.config?.temperature).toBe(0.7);
    expect(params).not.toHaveProperty("generationConfig");
  });

  it("defaults temperature to 0.2 and omits JSON fields when no schema is given", async () => {
    mockGenerateContent.mockClear();
    const provider = new GeminiProvider({ apiKey: "test-key" });
    await provider.generate({ user: "Hi" });

    const [params] = mockGenerateContent.mock.calls.at(-1)!;
    expect(params.config?.temperature).toBe(0.2);
    expect(params.config).not.toHaveProperty("responseMimeType");
    expect(params.config).not.toHaveProperty("responseSchema");
  });

  it("puts the JSON schema in `config` when one is requested", async () => {
    mockGenerateContent.mockClear();
    const schema = { type: "object", properties: { a: { type: "string" } } };
    const provider = new GeminiProvider({ apiKey: "test-key" });
    await provider.generate({ user: "Hi", jsonSchema: schema as any });

    const [params] = mockGenerateContent.mock.calls.at(-1)!;
    expect(params.config?.responseMimeType).toBe("application/json");
    expect(params.config?.responseSchema).toEqual(schema);
  });

  it("name is 'gemini'", () => {
    const provider = new GeminiProvider({ apiKey: "test-key" });
    expect(provider.name).toBe("gemini");
  });
});
