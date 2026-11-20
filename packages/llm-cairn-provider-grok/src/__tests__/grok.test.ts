import { describe, it, expect, vi } from "vitest";

const mockCreate = vi.fn();
const capturedCtor: any = {};
vi.mock("openai", () => ({
  default: class FakeOpenAI {
    responses = { create: mockCreate };
    constructor(args: any) { Object.assign(capturedCtor, args); }
  },
}));

import { GrokProvider } from "../index.js";

describe("GrokProvider", () => {
  it("name is 'grok'", () => {
    expect(new GrokProvider({ apiKey: "k" }).name).toBe("grok");
  });

  it("points the OpenAI SDK at the xAI base URL", () => {
    new GrokProvider({ apiKey: "k" });
    expect(capturedCtor.baseURL).toBe("https://api.x.ai/v1");
    expect(capturedCtor.apiKey).toBe("k");
  });

  it("generate resolves req.model over the default and returns text/usage", async () => {
    mockCreate.mockResolvedValueOnce({
      output: [{ content: [{ type: "output_text", text: "hi" }] }],
      model: "grok-4", usage: { input_tokens: 3, output_tokens: 4 },
    });
    const p = new GrokProvider({ apiKey: "k", model: "grok-4" });
    const r = await p.generate({ user: "yo", model: "grok-3" });
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "grok-3" }));
    expect(r.text).toBe("hi");
    expect(r.usage).toEqual({ inputTokens: 3, outputTokens: 4 });
  });
});
