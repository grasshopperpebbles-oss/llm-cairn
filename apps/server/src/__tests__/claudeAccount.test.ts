import { describe, it, expect } from "vitest";
import { classifyClaudeAccountFailure, ClaudeAccountError } from "../lib/cli/claudeAccount.js";

describe("classifyClaudeAccountFailure", () => {
  it.each([
    ["Not logged in · Please run /login", "signed_out"],
    ["Invalid API key · Please run /login", "signed_out"],
    ["OAuth token has expired", "signed_out"],
    ["Claude AI usage limit reached|1765000000", "usage_limit"],
    ["You've hit your limit · resets 3pm", "usage_limit"],
    ["claude did not return JSON", null],
    ["Not logged in", null],
  ])("%s -> %s", (text, reason) => {
    expect(classifyClaudeAccountFailure(text)).toBe(reason);
  });
  it("the error carries the reason", () => {
    expect(new ClaudeAccountError("usage_limit").reason).toBe("usage_limit");
  });
});
