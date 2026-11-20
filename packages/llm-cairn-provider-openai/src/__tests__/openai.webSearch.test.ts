import { describe, it, expect, vi } from "vitest";
import { OpenAIProvider } from "../index.js";

const mockCreate = vi.fn();

vi.mock("openai", () => {
  return {
    default: class FakeOpenAI {
      responses = { create: mockCreate };
    },
  };
});

describe("OpenAIProvider.webSearch()", () => {
  it("returns parsed text + URL citations from Responses-API output", async () => {
    mockCreate.mockResolvedValueOnce({
      output: [
        {
          content: [
            { type: "output_text", text: '{"title": "OK"}' },
          ],
        },
      ],
      output_text: '{"title": "OK"}',
      model: "gpt-4o",
      usage: { input_tokens: 80, output_tokens: 40 },
      annotations: [
        {
          type: "url_citation",
          start_index: 0,
          end_index: 16,
          url: "https://example.com/openai-cite",
          title: "Example Citation",
        },
      ],
    });

    const provider = new OpenAIProvider({ apiKey: "test" });
    const r = await provider.webSearch({
      user: "find X",
      jsonSchema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
    });
    expect(r.text).toBe('{"title": "OK"}');
    expect(r.usage).toEqual({ inputTokens: 80, outputTokens: 40 });
    expect(r.sources.length).toBeGreaterThanOrEqual(1);
    expect(r.sources[0].url).toBe("https://example.com/openai-cite");
  });

  it("supportsWebSearch() returns true", () => {
    const provider = new OpenAIProvider({ apiKey: "test" });
    expect(provider.supportsWebSearch()).toBe(true);
  });
});
