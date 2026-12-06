import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@grasshopperpebbles/llm-cairn";

export interface CliRequest {
  system?: string;
  user?: string;
  messages?: ChatMessage[];
  jsonSchema?: unknown;
  model?: string;
}

/** One assistant CLI, run headless: no tools where the CLI allows, no project settings, no session persistence. */
export interface CliAdapter {
  name: "claude" | "cursor-agent" | "codex";
  /** Default binary name; a config `path` overrides it. */
  command: string;
  supportsImages: boolean;
  /** Set when the prompt travels in argv rather than stdin. */
  maxArgPromptChars?: number;
  buildArgs(req: CliRequest, imagePaths?: readonly string[]): string[];
  /**
   * Writes image bytes to temp files for a CLI that takes `-i` paths. The caller deletes them
   * after the process exits. Absent on adapters that embed images in stdin.
   */
  prepare?(req: CliRequest): { imagePaths: string[]; cleanup: () => void };
  buildStdin(req: CliRequest): string;
  /**
   * Throws Error with the CLI's own message when the CLI reports an error. `exit` is how the CLI exited (omitted means
   * 0); the adapter decides whether a non-zero exit is still an answer.
   */
  parseOutput(raw: string, req: CliRequest, exit?: CliExit): { text: string; usage: { inputTokens: number; outputTokens: number } | null; model?: string };
}

export class CliTimeoutError extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`${command} timed out after ${timeoutMs} ms`);
    this.name = "CliTimeoutError";
  }
}

export class CliNotFoundError extends Error {
  constructor(command: string) {
    super(`${command} is not installed or not on PATH`);
    this.name = "CliNotFoundError";
  }
}

/** The caller left (its connection closed) and the CLI was stopped, or never started. */
export class CliAbortedError extends Error {
  constructor() {
    super("The caller disconnected; the CLI was stopped");
    this.name = "CliAbortedError";
  }
}

/** Runs a CLI and returns its stdout. An aborted `signal` stops the process; the promise rejects CliAbortedError once it has closed. */
export type RunCli = (command: string, args: string[], stdin: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;

/** How the CLI exited, passed to `parseOutput` so the adapter decides whether a non-zero exit is still an answer. */
export interface CliExit {
  code: number | null;
  /** What the CLI said: its stderr tail, or the start of stdout when stderr was empty (see exitDetail). */
  stderr: string;
  /** The stderr tail alone, never stdout. Set by runForOutput. */
  stderrOnly?: string;
}

const DETAIL_CHARS = 300;

/** The last DETAIL_CHARS of a CLI's stderr: the real error comes last (codex prints a banner first). */
const stderrTail = (stderr: string) => stderr.trim().slice(-DETAIL_CHARS);

/**
 * What a failed CLI said: the tail of its stderr, or when that is empty (a sign-in screen goes to stdout) the first
 * DETAIL_CHARS of stdout, ANSI escapes stripped.
 */
export function exitDetail(stdout: string, stderr: string): string {
  const err = stderrTail(stderr);
  if (err) return err;
  // eslint-disable-next-line no-control-regex
  return stdout.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "").trim().slice(0, DETAIL_CHARS);
}

/** The CLI exited non-zero. Carries what it printed: an adapter may still accept the output (claude's success envelope). */
export class CliExitError extends Error {
  constructor(command: string, public code: number | null, public stdout: string, public stderr: string) {
    super(`${command} exited ${code}: ${exitDetail(stdout, stderr)}`);
    this.name = "CliExitError";
  }
}

/** Runs the CLI and returns its stdout with the exit, turning a non-zero exit into data for `parseOutput`. */
export async function runForOutput(p: Promise<string>): Promise<{ raw: string; exit: CliExit }> {
  try {
    return { raw: await p, exit: { code: 0, stderr: "" } };
  } catch (e) {
    if (e instanceof CliExitError) return { raw: e.stdout, exit: { code: e.code, stderr: exitDetail(e.stdout, e.stderr), stderrOnly: stderrTail(e.stderr) } };
    throw e;
  }
}

/** The error an adapter throws for a non-zero exit it does not accept. */
export const exitError = (name: string, exit: CliExit) => new Error(`${name} exited ${exit.code}: ${stderrTail(exit.stderr)}`);

/**
 * The environment a spawned assistant CLI gets. It is built from these names only, never inherited whole.
 *
 * Why: the engine's own environment holds paid API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...) and the engine's
 * service key. The CLIs prefer an API key over the signed-in subscription when one is set (claude reads
 * ANTHROPIC_API_KEY, codex OPENAI_API_KEY / CODEX_API_KEY, cursor-agent CURSOR_API_KEY), so an inherited key would
 * bill a "self" request with the live-API guard on (LLM_CAIRN_BLOCK_LIVE_API=1). cursor-agent also runs with all tools, so anything in
 * its environment is readable by the model. A signed-in CLI needs only these: PATH to find itself and node, HOME
 * for its sign-in and config, the user and shell names, a temp dir, locale and terminal type, and macOS's
 * CoreFoundation text encoding.
 */
export const CLI_ENV_ALLOWLIST = {
  names: ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM", "__CF_USER_TEXT_ENCODING"],
  prefixes: ["LC_"],
} as const;

/** Never passed to a CLI, even when an allowlisted name or prefix matches. */
export const CLI_ENV_DENYLIST: readonly RegExp[] = [
  /_API_KEY$/i, /_TOKEN$/i, /_SECRET$/i,
  /^ANTHROPIC_/i, /^OPENAI_/i, /^GOOGLE_/i, /^GEMINI_/i, /^XAI_/i, /^LLM_CAIRN_/i, /^OPENAI_COMPATIBLE_/i,
];

export function cliChildEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const allowed = (CLI_ENV_ALLOWLIST.names as readonly string[]).includes(name) || CLI_ENV_ALLOWLIST.prefixes.some((p) => name.startsWith(p));
    if (allowed && !CLI_ENV_DENYLIST.some((re) => re.test(name))) env[name] = value;
  }
  return env;
}

/** After a timeout's SIGTERM, how long the CLI gets to exit before SIGKILL. */
export const CLI_KILL_GRACE_MS = 5_000;

// An empty working directory, so the CLI picks up no project settings, CLAUDE.md or hooks.
let emptyCwd: string | undefined;

/**
 * Builds the runner over a spawn function (tests pass a fake child). The promise settles only once the child has
 * exited ('close'), so a caller's concurrency slot is held until the process is really gone: on timeout the child
 * gets SIGTERM, then SIGKILL after CLI_KILL_GRACE_MS, and the CliTimeoutError comes when it closes.
 */
export function makeRunCliProcess(spawnImpl: typeof spawn = spawn): RunCli {
  return (command, args, stdin, timeoutMs, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new CliAbortedError()); return; }
      emptyCwd ??= mkdtempSync(join(tmpdir(), "llm-cairn-self-"));
      const child = spawnImpl(command, args, { cwd: emptyCwd, env: cliChildEnv(), stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => child.kill("SIGKILL"), CLI_KILL_GRACE_MS);
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      const onAbort = () => { aborted = true; stop(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      const clearTimers = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); signal?.removeEventListener("abort", onAbort); };
      child.stdout!.on("data", (chunk) => { stdout += chunk; });
      child.stderr!.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (err) => {
        clearTimers();
        reject((err as NodeJS.ErrnoException).code === "ENOENT" ? new CliNotFoundError(command) : err);
      });
      child.on("close", (code) => {
        clearTimers();
        if (aborted) reject(new CliAbortedError());
        else if (timedOut) reject(new CliTimeoutError(command, timeoutMs));
        else if (code === 0) resolve(stdout);
        else reject(new CliExitError(command, code, stdout, stderr));
      });
      child.stdin!.on("error", () => { /* the process died before reading stdin; close/error reports it */ });
      child.stdin!.end(stdin);
    });
}

export const runCliProcess: RunCli = makeRunCliProcess();

export function stripJsonFence(text: string): string {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenced ? fenced[1] : text.trim();
}
