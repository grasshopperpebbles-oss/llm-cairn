import { flattenMessages } from "../normalizeMessages.js";
import { exitError, type CliAdapter, type CliRequest } from "./adapter.js";

/**
 * cursor-agent adapter. Facts from `cursor-agent --help` (2026-11-09):
 *  - `-p/--print` runs non-interactively "with access to all tools, including write and bash". There is NO flag to
 *    disable tools, so this adapter cannot sandbox the model. The runner therefore runs it from the shared empty temp
 *    directory (nothing to read or damage there) and it is only reachable by self-mode requests.
 *  - `--trust` only marks the empty temp cwd as a trusted workspace; without it, a directory cursor-agent has not seen
 *    stops at a "Workspace Trust Required" prompt and the run hangs until the timeout (observed in testing). It does NOT
 *    approve commands. `--sandbox enabled` runs commands sandboxed.
 *  - `-f/--force` and `--yolo` auto-approve commands. This adapter NEVER passes them (a test asserts that).
 *  - Live-verified 2026-11-09 with `--trust --sandbox enabled`: exits 0. Needs a one-time `cursor-agent login`.
 *  - The prompt is a positional argument (argv), so the runner refuses prompts over `maxArgPromptChars`.
 */

const JSON_INSTRUCTION = (schema: unknown) =>
  `Reply with only a JSON value matching this JSON Schema, with no prose and no code fence:\n${JSON.stringify(schema)}`;

function promptOf(req: CliRequest): string {
  const body = req.messages ? flattenMessages(req.messages) : req.user ?? "";
  const withSystem = req.system ? `${req.system}\n\n${body}` : body;
  return req.jsonSchema ? `${withSystem}\n\n${JSON_INSTRUCTION(req.jsonSchema)}` : withSystem;
}

export const cursorAgentAdapter: CliAdapter = {
  name: "cursor-agent",
  command: "cursor-agent",
  supportsImages: false,
  maxArgPromptChars: 100000,
  buildArgs(req) {
    const args = ["-p", "--output-format", "json", "--trust", "--sandbox", "enabled"];
    if (req.model) args.push("--model", req.model);
    args.push(promptOf(req));
    return args;
  },
  buildStdin: () => "",
  parseOutput(raw, _req, exit) {
    // Its exit-code contract is unverified, so a non-zero exit is a failure whatever stdout says.
    if (exit && exit.code !== 0) throw exitError("cursor-agent", exit);
    let envelope: { result?: string; is_error?: boolean; usage?: Record<string, unknown> } | undefined;
    try {
      envelope = JSON.parse(raw.trim());
    } catch {
      throw new Error(`cursor-agent printed unparseable output: ${raw.slice(0, 200)}`);
    }
    if (!envelope || typeof envelope !== "object") throw new Error(`cursor-agent printed unparseable output: ${raw.slice(0, 200)}`);
    if (envelope.is_error) throw new Error(`cursor-agent reported an error: ${envelope.result ?? "unknown"}`);
    const u = envelope.usage;
    const num = (...keys: string[]) => keys.map((k) => u?.[k]).find((v): v is number => typeof v === "number");
    const inputTokens = num("inputTokens", "input_tokens");
    const outputTokens = num("outputTokens", "output_tokens");
    // Token field names are not in cursor-agent's docs; both spellings are read, anything else gives null usage.
    return { text: envelope.result ?? "", usage: inputTokens === undefined && outputTokens === undefined ? null : { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 } };
  },
};
