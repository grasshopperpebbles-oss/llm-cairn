import type { OrchestratorRequest } from "@grasshopperpebbles/llm-cairn";
import { runCliProcess, runForOutput, stripJsonFence } from "./cli/adapter.js";
import { claudeAdapter } from "./cli/claude.js";

/** What a "self" request returns: the OrchestratorResponse shape, with "self" as the provider. */
export interface SelfResponse {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  providerUsed: "self";
  model: string | undefined;
  latencyMs: number;
  attemptCount: 1;
  fallbackOccurred: false;
}

export type RunClaude = (args: string[], input: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;

/** The gateway passes config.selfTimeoutMs; this is the value when a caller passes none. */
const DEFAULT_SELF_TIMEOUT_MS = 60_000;

/** Runs `claude` headless. Signed in with the local user's own Claude account; the child env is allowlisted, so it never sees an API key. */
export const runClaudeCli: RunClaude = (args, input, timeoutMs, signal) =>
  runCliProcess(process.env.CLAUDE_CLI_PATH || claudeAdapter.command, args, input, timeoutMs, signal);

type SelfRequest = Partial<Pick<OrchestratorRequest, "system" | "user" | "jsonSchema" | "messages" | "model">> & { timeoutMs?: number };

export async function completeAsSelf(req: SelfRequest, run: RunClaude = runClaudeCli, selfTimeoutMs: number = DEFAULT_SELF_TIMEOUT_MS, signal?: AbortSignal): Promise<SelfResponse> {
  const started = Date.now();
  const { raw, exit } = await runForOutput(run(claudeAdapter.buildArgs(req), claudeAdapter.buildStdin(req), req.timeoutMs ?? selfTimeoutMs, signal));
  const parsed = claudeAdapter.parseOutput(raw, req, exit);

  let text = parsed.text;
  if (req.jsonSchema) {
    text = stripJsonFence(text);
    try {
      JSON.parse(text);
    } catch {
      throw new Error(`claude did not return JSON: ${text.slice(0, 200)}`);
    }
  }
  return {
    text,
    usage: parsed.usage,
    providerUsed: "self",
    model: parsed.model,
    latencyMs: Date.now() - started,
    attemptCount: 1,
    fallbackOccurred: false,
  };
}
