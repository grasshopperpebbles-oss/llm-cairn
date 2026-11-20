import { describe, it, expect, vi } from "vitest";
import { GeminiProvider } from "../index.js";

const mockGenerateContent = vi.fn();

vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: class FakeGenAI {
      models = { generateContent: mockGenerateContent };
    },
  };
});

describe("GeminiProvider.webSearch()", () => {
  it("returns parsed text + grounding sources from Gemini googleSearch response", async () => {
    mockGenerateContent.mockResolvedValueOnce({
      text: '{"title": "Found"}',
      candidates: [
        {
          content: { parts: [{ text: '{"title": "Found"}' }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: "https://example.com/g1", title: "Source 1" } },
              { web: { uri: "https://example.com/g2", title: "Source 2" } },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 },
    });

    const provider = new GeminiProvider({ apiKey: "test" });
    const r = await provider.webSearch({
      user: "find X",
      jsonSchema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
    });
    expect(r.text).toBe('{"title": "Found"}');
    expect(r.usage).toEqual({ inputTokens: 60, outputTokens: 30 });
    expect(r.sources).toHaveLength(2);
    expect(r.sources[0].url).toBe("https://example.com/g1");
  });

  it("supportsWebSearch() returns true", () => {
    const provider = new GeminiProvider({ apiKey: "test" });
    expect(provider.supportsWebSearch()).toBe(true);
  });
});
