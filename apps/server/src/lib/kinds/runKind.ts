import { access } from "node:fs/promises";
import { OrchestratorError, type ChatMessage, type StreamEvent } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle } from "../buildOrchestrator.js";
import { ClaudeAccountError } from "../cli/claudeAccount.js";
import { CliBusyError, type CliSlots } from "../cli/cliSlots.js";
import { CliAbortedError, CliNotFoundError, CliTimeoutError, runCliProcess, runForOutput, stripJsonFence, type CliExit, type RunCli } from "../cli/adapter.js";
import { CLI_ADAPTERS } from "../cli/registry.js";
import { flattenMessages, hasImages } from "../normalizeMessages.js";
import { getKindTarget, isPaidTarget, type CliTarget, type OpenAICompatibleTarget, type Kind, type KindsConfig, type KindTarget } from "./config.js";
import { KindError, badJson, cliNotFound, imagesUnsupported, kindNotConfigured, promptTooLarge, providerError, selfOnly, streamUnsupported, targetUnavailable, timedOut } from "./errors.js";
import { runOpenAICompatible, streamOpenAICompatible } from "./openaiCompatibleTarget.js";
import { MODE_BY_PROVIDER, runProvider, type ProviderTargetDeps } from "./providerTarget.js";
import { LimiterTimeoutError, makeLimiter } from "./limiter.js";

export interface KindDeps {
  kinds: KindsConfig;
  selfMode: boolean;
  /**
   * LLM_CAIRN_BLOCK_LIVE_API=1: a paid target is never used as a fallback. The live-API guard judges only the
   * requested kind, before the route runs; this covers the kinds it falls back to. Required, so no caller can
   * leave it out and open a paid fallback by omission.
   */
  blockPaid: boolean;
  runCli?: RunCli;
  /** Shared limit on CLI processes; absent means unlimited. */
  cliSlots?: CliSlots;
  /** Aborted when the caller leaves: a waiting request never runs, a running CLI is stopped. */
  signal?: AbortSignal;
  /** HTTP client for openai-compatible targets; tests pass a fake. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  /** Tests inject an orchestrator over fake providers. */
  buildOrchestratorImpl?: ProviderTargetDeps["buildOrchestratorImpl"];
}

export interface KindRequest {
  system?: string;
  user?: string;
  messages?: ChatMessage[];
  jsonSchema?: unknown;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface KindResponse {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  providerUsed: "self" | "openai-compatible" | "anthropic" | "gemini" | "openai";
  model: string | undefined;
  latencyMs: number;
  /** Calls made to the target. Provider targets with a jsonSchema may retry once on the same provider (two paid calls). */
  attemptCount: number;
  /** True when the requested kind's target could not run the request and a fallback kind answered. */
  fallbackOccurred: boolean;
  /** The kind requested, even when a fallback answered. */
  kind: Kind;
  /** The kind that answered; present only when a fallback did. */
  fallbackKind?: Kind;
}

// One limiter per kind target, built on first use so concurrency is shared across requests.
// Keyed by the target object, so a different config (tests) gets its own limiter.
const limiters = new WeakMap<object, ReturnType<typeof makeLimiter>>();
export function limiterFor(target: CliTarget | OpenAICompatibleTarget) {
  let l = limiters.get(target);
  if (!l) { l = makeLimiter(target.maxConcurrency); limiters.set(target, l); }
  return l;
}

async function runCliKind(kind: Kind, target: CliTarget, req: KindRequest, deps: KindDeps): Promise<KindResponse> {
  const adapter = CLI_ADAPTERS[target.cli];
  const where = `the ${target.cli} CLI`;
  if (!deps.selfMode) throw selfOnly(kind, target.cli);
  if (!adapter.supportsImages && hasImages(req.messages)) throw imagesUnsupported(kind, where);

  const cliReq = { system: req.system, user: req.user, messages: req.messages, jsonSchema: req.jsonSchema, model: target.model };
  const prepared = adapter.supportsImages && hasImages(req.messages) ? adapter.prepare?.(cliReq) : undefined;
  const args = adapter.buildArgs(cliReq, prepared?.imagePaths);
  if (adapter.maxArgPromptChars !== undefined && Math.max(0, ...args.map((a) => a.length)) > adapter.maxArgPromptChars) {
    prepared?.cleanup();
    throw promptTooLarge(kind, target.cli, adapter.maxArgPromptChars);
  }

  const timeoutMs = req.timeoutMs ?? target.timeoutMs;
  const started = Date.now();
  const deadline = started + timeoutMs;
  const run = deps.runCli ?? runCliProcess;
  let raw: string;
  let exit: CliExit;
  try {
    const signal = deps.signal;
    const spawn = () => {
      if (signal?.aborted) throw new CliAbortedError();
      return runForOutput(run(target.path ?? adapter.command, args, adapter.buildStdin(cliReq), Math.max(1, deadline - Date.now()), signal));
    };
    ({ raw, exit } = await limiterFor(target)(deadline, () => (deps.cliSlots ? deps.cliSlots(deadline, spawn, signal) : spawn())));
  } catch (e) {
    if (e instanceof CliAbortedError) throw new KindError(499, "CLIENT_CLOSED", e.message);
    if (e instanceof CliBusyError) throw new KindError(503, "ENGINE_BUSY", e.message);
    if (e instanceof LimiterTimeoutError || e instanceof CliTimeoutError) throw timedOut(kind, timeoutMs / 1000, where);
    if (e instanceof CliNotFoundError) throw cliNotFound(kind, target.cli);
    throw providerError(kind, where, e instanceof Error ? e.message : String(e));
  } finally {
    prepared?.cleanup();
  }

  let parsed;
  try {
    parsed = adapter.parseOutput(raw, cliReq, exit);
  } catch (e) {
    if (e instanceof ClaudeAccountError) throw new KindError(503, "ENGINE_ACCOUNT_UNAVAILABLE", e.message, { reason: e.reason });
    throw providerError(kind, where, e instanceof Error ? e.message : String(e));
  }
  let text = parsed.text;
  if (req.jsonSchema) {
    text = stripJsonFence(text);
    try { JSON.parse(text); } catch { throw badJson(kind, where); }
  }
  return {
    text,
    usage: parsed.usage,
    providerUsed: "self",
    model: parsed.model ?? target.model,
    latencyMs: Date.now() - started,
    attemptCount: 1,
    fallbackOccurred: false,
    kind,
  };
}

async function runOpenAICompatibleLimited(kind: Kind, target: OpenAICompatibleTarget, req: KindRequest, fetchImpl?: typeof fetch): Promise<KindResponse> {
  const timeoutMs = req.timeoutMs ?? target.timeoutMs;
  const deadline = Date.now() + timeoutMs;
  try {
    return await limiterFor(target)(deadline, () => runOpenAICompatible(kind, target, req, Math.max(1, deadline - Date.now()), fetchImpl));
  } catch (e) {
    if (e instanceof LimiterTimeoutError) throw timedOut(kind, timeoutMs / 1000, `${target.model} at ${target.baseUrl}`);
    throw e;
  }
}

/** The target as a phrase for messages, e.g. "local-model at http://host:1234/v1". */
function whereOf(target: KindTarget): string {
  switch (target.type) {
    case "openai-compatible":
      return `${target.model} at ${target.baseUrl}`;
    case "cli":
      return `the ${target.cli} CLI`;
    case "provider":
      return `${target.provider} (${target.model})`;
  }
}

/** True when the path exists. Async, so a slow or hung mount doesn't block the event loop. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A target whose requiresPath is missing is not called. Checked per request: a drive can come and go. */
export async function checkRequiredPath(kind: Kind, target: KindTarget): Promise<void> {
  if (target.requiresPath && !(await pathExists(target.requiresPath))) throw targetUnavailable(kind, whereOf(target), target.requiresPath);
}

/**
 * One deadline for the whole chain when the request carries timeoutMs: each hop gets the time left, so a fallback
 * can't stretch the request past what the caller asked for. Without a request timeoutMs, each hop uses its own.
 */
function chainDeadline(req: KindRequest): number | undefined {
  return req.timeoutMs === undefined ? undefined : Date.now() + req.timeoutMs;
}

/** The request for a fallback hop, or undefined when the deadline has passed. */
function hopRequest(req: KindRequest, deadline: number | undefined): KindRequest | undefined {
  if (deadline === undefined) return req;
  const left = deadline - Date.now();
  return left > 0 ? { ...req, timeoutMs: left } : undefined;
}

/** Codes that mean the request never ran on the target, so another target may run it. */
const FALLBACK_CODES = new Set(["TARGET_UNREACHABLE", "TARGET_MODEL_UNAVAILABLE", "TARGET_UNAVAILABLE"]);

/**
 * The kind to try next after `kind` failed with `error`, or undefined to throw `error`. Falls back only when the
 * request never ran, the caller is still there, and the fallback may be used by this caller: not a paid target while
 * live API use is blocked, not a cli target for a caller that isn't self. `tried` stops a cycle the schema missed.
 */
function nextKind(kind: Kind, target: KindTarget, error: unknown, deps: KindDeps, tried: Set<Kind>, signal?: AbortSignal): Kind | undefined {
  if (!(error instanceof KindError) || !FALLBACK_CODES.has(error.code)) return undefined;
  const next = target.fallback;
  if (next === undefined || tried.has(next) || signal?.aborted) return undefined;
  const nextTarget = getKindTarget(deps.kinds, next);
  if (!nextTarget) return undefined;
  if (deps.blockPaid && isPaidTarget(nextTarget)) return undefined;
  if (nextTarget.type === "cli" && !deps.selfMode) return undefined;
  console.warn(`[kind] ${kind} -> ${next} (${error.code})`);
  tried.add(next);
  return next;
}

async function runTarget(kind: Kind, target: KindTarget, req: KindRequest, deps: KindDeps): Promise<KindResponse> {
  if (target.type === "cli" && !deps.selfMode) throw selfOnly(kind, target.cli);
  // Awaited only when set, so a target without one starts in the same tick as before.
  if (target.requiresPath) await checkRequiredPath(kind, target);
  switch (target.type) {
    case "cli":
      return runCliKind(kind, target, req, deps);
    case "openai-compatible":
      return runOpenAICompatibleLimited(kind, target, req, deps.fetchImpl);
    case "provider":
      return runProvider(kind, target, req, req.timeoutMs ?? target.timeoutMs, deps);
  }
}

/**
 * Resolves the kind's target from config and runs it. Throws KindError for every failure. When the target can't run
 * the request (unreachable, no such model, requiresPath missing) and names a fallback kind, that kind runs the same
 * request, its own checks and fallback included. If the fallback can't be used, the original error is thrown.
 * A request timeoutMs covers the whole chain; when no time is left for the next hop, the last error is thrown.
 */
export async function runKind(kind: Kind, req: KindRequest, deps: KindDeps): Promise<KindResponse> {
  const tried = new Set<Kind>([kind]);
  const deadline = chainDeadline(req);
  let current = kind;
  let lastError: unknown;
  for (;;) {
    const target = getKindTarget(deps.kinds, current);
    if (!target) throw kindNotConfigured(current);
    const hopReq = current === kind ? req : hopRequest(req, deadline);
    if (!hopReq) throw lastError;
    try {
      const r = await runTarget(current, target, hopReq, deps);
      return current === kind ? r : { ...r, kind, fallbackOccurred: true, fallbackKind: current };
    } catch (e) {
      const next = nextKind(current, target, e, deps, tried, deps.signal);
      if (next === undefined) throw e;
      lastError = e;
      current = next;
    }
  }
}

/**
 * Streams a kind from a target that can stream. CLI targets and providers without `stream()` throw. Falls back the
 * same way as runKind (one deadline across the chain included), but only before the first event is yielded, and
 * never once an openai-compatible target has answered with a 2xx.
 */
export async function* streamKind(
  kind: Kind,
  req: KindRequest,
  deps: KindDeps,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const tried = new Set<Kind>([kind]);
  const deadline = chainDeadline(req);
  let current = kind;
  let lastError: unknown;
  for (;;) {
    const target = getKindTarget(deps.kinds, current);
    if (!target) throw kindNotConfigured(current);
    const hopReq = current === kind ? req : hopRequest(req, deadline);
    if (!hopReq) throw lastError;
    let yielded = false;
    try {
      for await (const event of streamTarget(current, target, hopReq, deps, signal)) {
        yielded = true;
        yield event;
      }
      return;
    } catch (e) {
      const next = yielded ? undefined : nextKind(current, target, e, deps, tried, signal);
      if (next === undefined) throw e;
      lastError = e;
      current = next;
    }
  }
}

async function* streamTarget(
  kind: Kind,
  target: KindTarget,
  req: KindRequest,
  deps: KindDeps,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  if (target.type === "cli") {
    if (!deps.selfMode) throw selfOnly(kind, target.cli);
    throw streamUnsupported(kind, `the ${target.cli} CLI`);
  }
  // Awaited only when set, so a target without one starts in the same tick as before.
  if (target.requiresPath) await checkRequiredPath(kind, target);
  if (target.type === "provider") {
    const where = `${target.provider} ${target.model}`;
    const orchestrator = (deps.buildOrchestratorImpl ?? buildOrchestrator)({
      envKeys: deps.envKeys,
      defaultTimeoutMs: deps.defaultTimeoutMs,
    });
    try {
      yield* orchestrator.stream({
        system: req.system,
        user: req.messages ? flattenMessages(req.messages) : req.user ?? "",
        messages: req.messages,
        jsonSchema: req.jsonSchema,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        mode: MODE_BY_PROVIDER[target.provider],
        model: target.model,
        timeoutMs: req.timeoutMs ?? target.timeoutMs,
      }, { signal });
    } catch (e) {
      if (e instanceof OrchestratorError && e.code === "CAPABILITY_UNSUPPORTED") throw streamUnsupported(kind, where);
      if (e instanceof OrchestratorError && e.code === "TIMEOUT") throw timedOut(kind, (req.timeoutMs ?? target.timeoutMs) / 1000, where);
      if (e instanceof OrchestratorError) throw providerError(kind, where, e.message);
      throw e;
    }
    return;
  }

  const timeoutMs = req.timeoutMs ?? target.timeoutMs;
  const deadline = Date.now() + timeoutMs;
  const where = `${target.model} at ${target.baseUrl}`;
  let free: (() => void) | undefined;
  try {
    free = await limiterFor(target).occupy(deadline);
  } catch (e) {
    if (e instanceof LimiterTimeoutError) throw timedOut(kind, timeoutMs / 1000, where);
    throw e;
  }
  try {
    yield* streamOpenAICompatible(kind, target, req, Math.max(1, deadline - Date.now()), deps.fetchImpl, signal);
  } finally {
    free();
  }
}
