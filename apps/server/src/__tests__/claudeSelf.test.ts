import { describe, it, expect } from "vitest";
import type { ChatMessage } from "@grasshopperpebbles/llm-cairn";
import { completeAsSelf, type RunClaude } from "../lib/claudeSelf.js";
import { CliExitError } from "../lib/cli/adapter.js";
import { ClaudeAccountError } from "../lib/cli/claudeAccount.js";

/** What the CLI prints with --output-format stream-json: one JSON object per line, the answer in the "result" line. */
const streamOut = (result: Record<string, unknown>) =>
  [JSON.stringify({ type: "system", subtype: "init" }), JSON.stringify({ type: "result", subtype: "success", ...result })].join("\n");

function runner(stdout: string, seen: { args?: string[]; input?: string } = {}): RunClaude {
  return async (args, input) => {
    seen.args = args;
    seen.input = input;
    return stdout;
  };
}
/** The one user message sent on stdin. */
const sent = (input: string) => JSON.parse(input.trim()).message;

describe("completeAsSelf", () => {
  it("sends the prompt as one stream-json user message with the system prompt and no tools, and returns Claude's text", async () => {
    const seen: { args?: string[]; input?: string } = {};
    const out = await completeAsSelf({ system: "Be terse.", user: "Summarize this" }, runner(streamOut({ result: "ok", usage: { input_tokens: 10, output_tokens: 3 } }), seen));
    expect(sent(seen.input!)).toEqual({ role: "user", content: [{ type: "text", text: "Summarize this" }] });
    expect(seen.args).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--system-prompt", "Be terse.", "--tools", ""]));
    expect(seen.args).not.toContain("--model");
    expect(out.text).toBe("ok");
    expect(out.providerUsed).toBe("self");
    expect(out.usage).toEqual({ inputTokens: 10, outputTokens: 3 });
  });

  it("sends a conversation's images as image blocks, before the text, and the transcript as the text", async () => {
    const seen: { args?: string[]; input?: string } = {};
    const messages: ChatMessage[] = [
      { role: "user", content: "first ask" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: [{ type: "image", mediaType: "image/jpeg", data: "AAAA" }, { type: "text", text: "now this photo" }] },
    ];
    await completeAsSelf({ messages }, runner(streamOut({ result: "ok" }), seen));
    const content = sent(seen.input!).content;
    expect(content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
    expect(content.at(-1).type).toBe("text");
    expect(content.at(-1).text).toContain("User: first ask");
    expect(content.at(-1).text).toContain("Assistant: first answer");
    expect(content.at(-1).text).toContain("now this photo");
  });

  it("pins the requested model", async () => {
    const seen: { args?: string[]; input?: string } = {};
    const out = await completeAsSelf({ user: "x", model: "claude-sonnet-5-5" }, runner(streamOut({ result: "ok", modelUsage: { "claude-sonnet-5-5": {} } }), seen));
    expect(seen.args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5"]));
    expect(out.model).toBe("claude-sonnet-5-5");
  });

  it("asks for JSON matching the schema and strips a code fence from the reply", async () => {
    const schema = { type: "object", properties: { tags: { type: "array" } }, required: ["tags"] };
    const seen: { args?: string[]; input?: string } = {};
    const out = await completeAsSelf({ user: "Tag", jsonSchema: schema }, runner(streamOut({ result: "```json\n{\"tags\":[\"ok\"]}\n```" }), seen));
    expect(sent(seen.input!).content.at(-1).text).toContain(JSON.stringify(schema));
    expect(JSON.parse(out.text)).toEqual({ tags: ["ok"] });
  });

  it("fails when a schema was asked for and the reply is not JSON", async () => {
    await expect(completeAsSelf({ user: "Tag", jsonSchema: { type: "object" } }, runner(streamOut({ result: "sorry" })))).rejects.toThrow(/JSON/);
  });

  it("fails when Claude reports an error", async () => {
    await expect(completeAsSelf({ user: "x" }, runner(streamOut({ is_error: true, result: "Not logged in" })))).rejects.toThrow(/Not logged in/);
  });

  it("fails when the CLI prints no result line", async () => {
    await expect(completeAsSelf({ user: "x" }, runner(JSON.stringify({ type: "system" })))).rejects.toThrow(/no result/);
  });

  it("passes the request timeoutMs to the runner", async () => {
    let seen: number | undefined;
    const run: RunClaude = async (_a, _i, timeoutMs) => { seen = timeoutMs; return streamOut({ result: "ok" }); };
    await completeAsSelf({ user: "x", timeoutMs: 240000 }, run);
    expect(seen).toBe(240000);
  });

  it("uses the configured self timeout when the request has none", async () => {
    let seen: number | undefined;
    const run: RunClaude = async (_a, _i, timeoutMs) => { seen = timeoutMs; return streamOut({ result: "ok" }); };
    await completeAsSelf({ user: "x" }, run, 1234);
    expect(seen).toBe(1234);
  });

  it("falls back to 60s when neither request nor config gives one", async () => {
    let seen: number | undefined;
    const run: RunClaude = async (_a, _i, timeoutMs) => { seen = timeoutMs; return streamOut({ result: "ok" }); };
    await completeAsSelf({ user: "x" }, run);
    expect(seen).toBe(60000);
  });

  it("a non-zero exit with a success envelope is still the answer", async () => {
    const run: RunClaude = async () => { throw new CliExitError("claude", 1, streamOut({ result: "fine" }), "noise"); };
    expect((await completeAsSelf({ user: "x" }, run)).text).toBe("fine");
  });

  it("a non-zero exit with no envelope fails naming the exit", async () => {
    const run: RunClaude = async () => { throw new CliExitError("claude", 1, "", "Not logged in"); };
    await expect(completeAsSelf({ user: "x" }, run)).rejects.toThrow("claude exited 1: Not logged in");
  });

  it("an is_error envelope saying \"Please run /login\" throws ClaudeAccountError signed_out", async () => {
    const err = await completeAsSelf({ user: "x" }, runner(streamOut({ is_error: true, result: "Not logged in · Please run /login" }))).catch((e) => e);
    expect(err).toBeInstanceOf(ClaudeAccountError);
    expect(err.reason).toBe("signed_out");
  });

  it("a non-zero exit whose stderr says usage limit throws ClaudeAccountError usage_limit", async () => {
    const run: RunClaude = async () => { throw new CliExitError("claude", 1, "", "Claude AI usage limit reached|1765000000"); };
    const err = await completeAsSelf({ user: "x" }, run).catch((e) => e);
    expect(err).toBeInstanceOf(ClaudeAccountError);
    expect(err.reason).toBe("usage_limit");
  });

  it("a non-zero exit is not an account failure because an assistant message mentions a usage limit", async () => {
    const stdout = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Your plan has a usage limit reached at noon; you hit your limit." }] } }),
    ].join("\n");
    const run: RunClaude = async () => { throw new CliExitError("claude", 1, stdout, ""); };
    const err = await completeAsSelf({ user: "x" }, run).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ClaudeAccountError);
  });

  it("a non-zero exit whose plain stdout says usage limit is still an account failure", async () => {
    const run: RunClaude = async () => { throw new CliExitError("claude", 1, "Claude AI usage limit reached|1765000000\n", ""); };
    const err = await completeAsSelf({ user: "x" }, run).catch((e) => e);
    expect(err).toBeInstanceOf(ClaudeAccountError);
  });

  it("an is_error envelope about a context limit is an ordinary error", async () => {
    const err = await completeAsSelf({ user: "x" }, runner(streamOut({ is_error: true, result: "Context limit reached" }))).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ClaudeAccountError);
  });
});
