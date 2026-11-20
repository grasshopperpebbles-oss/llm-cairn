import { describe, it, expect } from "vitest";
import type {
  LLMProvider,
  WebSearchRequest,
  WebSearchResponse,
  ResearchSource,
} from "../types.js";

describe("LLMProvider interface — webSearch", () => {
  it("declares webSearch and supportsWebSearch as required methods", () => {
    const _shape: Pick<LLMProvider, "webSearch" | "supportsWebSearch"> | null = null;
    expect(_shape).toBeNull();
  });

  it("WebSearchRequest and WebSearchResponse types exist", () => {
    const req: WebSearchRequest = {
      user: "test",
      jsonSchema: { type: "object" },
    };
    const resp: WebSearchResponse = {
      text: "{}",
      usage: null,
      model: undefined,
      sources: [] as ResearchSource[],
      searchCallsUsed: 0,
    };
    expect(req.user).toBe("test");
    expect(resp.text).toBe("{}");
  });
});
