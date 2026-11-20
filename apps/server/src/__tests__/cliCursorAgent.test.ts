import { describe, it, expect } from "vitest";
import { cursorAgentAdapter } from "../lib/cli/cursorAgent.js";

describe("cursorAgentAdapter", () => {
  it("declares its identity and the argv prompt limit (enforced by runKind)", () => {
    expect(cursorAgentAdapter).toMatchObject({ name: "cursor-agent", command: "cursor-agent", supportsImages: false, maxArgPromptChars: 100000 });
  });

  it("buildArgs is -p --output-format json --trust --sandbox enabled [--model m] <prompt>, system first, and never -f, --force or --yolo", () => {
    const args = cursorAgentAdapter.buildArgs({ system: "Be terse.", user: "Summarize this", model: "sonnet-4" });
    expect(args).toEqual(["-p", "--output-format", "json", "--trust", "--sandbox", "enabled", "--model", "sonnet-4", "Be terse.\n\nSummarize this"]);
    for (const req of [{ user: "x" }, { user: "x", model: "m", jsonSchema: {} }]) {
      const a = cursorAgentAdapter.buildArgs(req);
      expect(a).not.toContain("-f");
      expect(a).not.toContain("--force");
      expect(a).not.toContain("--yolo");
    }
    expect(cursorAgentAdapter.buildArgs({ user: "x" })).toEqual(["-p", "--output-format", "json", "--trust", "--sandbox", "enabled", "x"]);
  });

  it("appends the JSON instruction when a schema is set, and flattens messages", () => {
    const prompt =  cursorAgentAdapter.buildArgs({ user: "go", jsonSchema: { type: "object" } }).at(-1)!;
    expect(prompt).toContain('Reply with only a JSON value matching this JSON Schema, with no prose and no code fence:\n{"type":"object"}');
    const p2 = cursorAgentAdapter.buildArgs({ messages: [{ role: "user", content: "hi" }] }).at(-1);
    expect(p2).toBe("User: hi");
  });

  it("sends nothing on stdin", () => {
    expect(cursorAgentAdapter.buildStdin({ user: "x" })).toBe("");
  });

  // Live-confirmed key set (2026-11-09 live check): duration_api_ms, duration_ms, is_error, request_id, result, session_id, subtype, type, usage.
  const live = { type: "result", subtype: "success", is_error: false, duration_ms: 1200, duration_api_ms: 1100, result: "ok", session_id: "s", request_id: "r" };

  it("parseOutput reads the result field of the json output; no usage key gives null usage", () => {
    expect(cursorAgentAdapter.parseOutput(JSON.stringify(live), {})).toEqual({ text: "ok", usage: null });
  });

  it("parseOutput maps usage (camelCase or snake_case token names) and ignores unknown shapes", () => {
    const camel = { ...live, usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 5 } };
    expect(cursorAgentAdapter.parseOutput(JSON.stringify(camel), {}).usage).toEqual({ inputTokens: 12, outputTokens: 3 });
    const snake = { ...live, usage: { input_tokens: 7, output_tokens: 2 } };
    expect(cursorAgentAdapter.parseOutput(JSON.stringify(snake), {}).usage).toEqual({ inputTokens: 7, outputTokens: 2 });
    expect(cursorAgentAdapter.parseOutput(JSON.stringify({ ...live, usage: { weird: 1 } }), {}).usage).toBeNull();
  });

  it("parseOutput throws with the CLI's text when is_error is true", () => {
    const raw = JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Not logged in" });
    expect(() => cursorAgentAdapter.parseOutput(raw, {})).toThrow(/Not logged in/);
  });

  it("parseOutput throws on unparseable output", () => {
    expect(() => cursorAgentAdapter.parseOutput("garbage", {})).toThrow(/cursor-agent/);
  });

  it("parseOutput rejects a non-zero exit even when stdout parses", () => {
    expect(() => cursorAgentAdapter.parseOutput(JSON.stringify({ result: "partial" }), {}, { code: 1, stderr: "boom" })).toThrow("cursor-agent exited 1: boom");
  });
});
