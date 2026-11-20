import { describe, it, expect } from "vitest";
import { claudeAdapter } from "../lib/cli/claude.js";
import { CLI_ADAPTERS } from "../lib/cli/registry.js";
import { stripJsonFence } from "../lib/cli/adapter.js";

const streamOut = (result: Record<string, unknown>) =>
  [JSON.stringify({ type: "system", subtype: "init" }), JSON.stringify({ type: "result", subtype: "success", ...result })].join("\n");

describe("claude adapter", () => {
  it("is registered as claude", () => {
    expect(CLI_ADAPTERS.claude).toBe(claudeAdapter);
    expect(claudeAdapter.supportsImages).toBe(true);
  });

  it("buildArgs matches today's flags", () => {
    expect(claudeAdapter.buildArgs({ user: "x" })).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "project"]);
    const args = claudeAdapter.buildArgs({ user: "x", system: "Be terse.", model: "claude-sonnet-5-5" });
    expect(args).toEqual(expect.arrayContaining(["--system-prompt", "Be terse.", "--model", "claude-sonnet-5-5"]));
  });

  it("buildStdin sends one stream-json user message", () => {
    const msg = JSON.parse(claudeAdapter.buildStdin({ user: "hi" }).trim()).message;
    expect(msg).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
  });

  it("parseOutput returns result text and usage", () => {
    const out = claudeAdapter.parseOutput(streamOut({ result: "ok", usage: { input_tokens: 4, output_tokens: 2 }, modelUsage: { m1: {} } }), {});
    expect(out).toEqual({ text: "ok", usage: { inputTokens: 4, outputTokens: 2 }, model: "m1" });
  });

  it("parseOutput throws the CLI's message when is_error is true", () => {
    expect(() => claudeAdapter.parseOutput(streamOut({ is_error: true, result: "Not logged in" }), {})).toThrow(/Not logged in/);
  });

  it("parseOutput throws \"claude printed no result\" when there is no result line", () => {
    expect(() => claudeAdapter.parseOutput(JSON.stringify({ type: "system" }), {})).toThrow(/claude printed no result/);
  });
});

describe("stripJsonFence", () => {
  it("strips a json fence and trims plain text", () => {
    expect(stripJsonFence("```json\n{\"a\":1}\n```")).toBe("{\"a\":1}");
    expect(stripJsonFence("  {\"a\":1} ")).toBe("{\"a\":1}");
  });

  it("parseOutput accepts a non-zero exit when the result envelope says success", () => {
    expect(claudeAdapter.parseOutput(streamOut({ result: "ok" }), {}, { code: 1, stderr: "noise" }).text).toBe("ok");
  });

  it("parseOutput names the exit when a non-zero exit printed no result", () => {
    expect(() => claudeAdapter.parseOutput("", {}, { code: 1, stderr: "Not logged in" })).toThrow("claude exited 1: Not logged in");
  });
});
