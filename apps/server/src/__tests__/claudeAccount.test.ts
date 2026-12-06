import { describe, it, expect } from "vitest";
import { classifyClaudeAccountFailure, ClaudeAccountError } from "../lib/cli/claudeAccount.js";

describe("classifyClaudeAccountFailure", () => {
  it.each([
    ["Not logged in · Please run /login", "signed_out"],
    ["Invalid API key · Please run /login", "signed_out"],
    ["OAuth token has expired", "signed_out"],
    ["Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.", "signed_out"],
    ["OAuth access token has been revoked", "signed_out"],
    ["Claude AI usage limit reached|1765000000", "usage_limit"],
    ["You've hit your limit · resets 3pm", "usage_limit"],
    ["Claude AI usage limit reached|1765000000 ", "usage_limit"],
    ["5-hour limit reached ∙ resets 3pm", "usage_limit"],
    ["Weekly limit reached ∙ resets Mon 9am", "usage_limit"],
    ["You're out of extra usage", "usage_limit"],
    ["claude did not return JSON", null],
    ["Context limit reached", null],
    ["Output token limit reached", null],
    ["Max turns limit reached", null],
    ["Not logged in", null],
  ])("%s -> %s", (text, reason) => {
    expect(classifyClaudeAccountFailure(text)).toBe(reason);
  });
  it("the error carries the reason", () => {
    expect(new ClaudeAccountError("usage_limit").reason).toBe("usage_limit");
  });
});
