import { flattenMessages } from "../normalizeMessages.js";
import { ClaudeAccountError, classifyClaudeAccountFailure } from "./claudeAccount.js";
import { exitError, type CliAdapter, type CliRequest } from "./adapter.js";

/**
 * The request as one stream-json user message: every image in the conversation as an image block, then the
 * conversation as text (the CLI takes one turn), with the schema instruction when JSON is wanted.
 */
function userMessage(req: CliRequest): string {
  const images = (req.messages ?? []).flatMap((m) =>
    typeof m.content === "string" ? [] : m.content.filter((p) => p.type === "image"),
  );
  const prompt = req.messages ? flattenMessages(req.messages) : req.user ?? "";
  const text = req.jsonSchema
    ? `${prompt}\n\nReply with only a JSON value matching this JSON Schema, with no prose and no code fence:\n${JSON.stringify(req.jsonSchema)}`
    : prompt;
  const content = [
    ...images.map((p) => ({ type: "image", source: { type: "base64", media_type: (p as { mediaType: string }).mediaType, data: (p as { data: string }).data } })),
    { type: "text", text },
  ];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

/**
 * The stdout that can carry an account message after a failed run: lines that are not JSON (a sign-in screen) and the
 * CLI's own "result" and "system" lines. Assistant and user messages are left out, so a model's words about usage
 * limits never read as the account being at its limit.
 */
function accountText(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => {
      if (!line.trim()) return false;
      try {
        const type = (JSON.parse(line) as { type?: unknown } | null)?.type;
        return type === "result" || type === "system";
      } catch {
        return true;
      }
    })
    .join("\n");
}

type Envelope = { type?: string; result?: string; is_error?: boolean; usage?: { input_tokens?: number; output_tokens?: number }; modelUsage?: Record<string, unknown> };

export const claudeAdapter: CliAdapter = {
  name: "claude",
  command: "claude",
  supportsImages: true,
  buildArgs(req) {
    // stream-json in, so the turn can carry images; stream-json out (the CLI requires it with stream-json in, and --verbose).
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "project"];
    if (req.system) args.push("--system-prompt", req.system);
    if (req.model) args.push("--model", req.model);
    return args;
  },
  buildStdin: userMessage,
  parseOutput(raw, _req, exit) {
    let envelope: Envelope | undefined;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Envelope;
        if (parsed.type === "result") envelope = parsed;
      } catch {
        // not a JSON line: ignore it, the result line is what counts
      }
    }
    // A success envelope is the answer even after a non-zero exit (kept from before); without one, the exit is the error.
    if (!envelope && exit && exit.code !== 0) {
      const reason = classifyClaudeAccountFailure(`${exit.stderrOnly ?? exit.stderr}\n${accountText(raw)}`);
      if (reason) throw new ClaudeAccountError(reason, exit.stderr);
      throw exitError("claude", exit);
    }
    if (!envelope) throw new Error(`claude printed no result: ${raw.slice(0, 200)}`);
    if (envelope.is_error) {
      const reason = classifyClaudeAccountFailure(envelope.result ?? "");
      if (reason) throw new ClaudeAccountError(reason, envelope.result);
    }
    if (envelope.is_error) throw new Error(`claude reported an error: ${envelope.result ?? "unknown"}`);
    return {
      text: envelope.result ?? "",
      usage: envelope.usage ? { inputTokens: envelope.usage.input_tokens ?? 0, outputTokens: envelope.usage.output_tokens ?? 0 } : null,
      model: envelope.modelUsage ? Object.keys(envelope.modelUsage)[0] : undefined,
    };
  },
};
