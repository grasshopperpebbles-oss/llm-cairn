import { describe, it, expect, vi } from "vitest";
import { AnthropicProvider } from "../index.js";

const mockCreate = vi.fn();

vi.mock("@anthropic-ai/sdk", () => {
  return {
    default: class FakeAnthropic {
      messages = { create: mockCreate };
    },
  };
});

describe("AnthropicProvider.webSearch()", () => {
  it("returns parsed text + sources from Anthropic web_search tool result", async () => {
    mockCreate.mockResolvedValueOnce({
      content: [
        { type: "text", text: '{"title": "Found it"}' },
        {
          type: "web_search_tool_result",
          tool_use_id: "tool_1",
          content: [
            { type: "web_search_result", url: "https://example.com/a", title: "Example A", page_age: "2026-05-01" },
            { type: "web_search_result", url: "https://example.com/b", title: "Example B", page_age: "2026-05-02" },
          ],
        },
      ],
      model: "claude-haiku-4-5-20251001",
      usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 2 } },
    });

    const provider = new AnthropicProvider({ apiKey: "test" });
    const r = await provider.webSearch({
      user: "find X",
      jsonSchema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
    });

    expect(r.text).toBe('{"title": "Found it"}');
    expect(r.sources).toHaveLength(2);
    expect(r.sources[0]).toMatchObject({ url: "https://example.com/a", title: "Example A" });
    expect(r.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(r.searchCallsUsed).toBe(2);
  });

  it("supportsWebSearch() returns true", () => {
    const provider = new AnthropicProvider({ apiKey: "test" });
    expect(provider.supportsWebSearch()).toBe(true);
  });
});
