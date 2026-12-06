import { OrchestratorError, type ChatMessage, type StreamEvent } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle } from "../buildOrchestrator.js";
import { ClaudeAccountError } from "../cli/claudeAccount.js";
import { CliBusyError, type CliSlots } from "../cli/cliSlots.js";
import { CliAbortedError, CliNotFoundError, CliTimeoutError, runCliProcess, runForOutput, stripJsonFence, type CliExit, type RunCli } from "../cli/adapter.js";
import { CLI_ADAPTERS } from "../cli/registry.js";
import { flattenMessages, hasImages } from "../normalizeMessages.js";
import { getKindTarget, type CliTarget, type OpenAICompatibleTarget, type Kind, type KindsConfig } from "./config.js";
import { KindError, badJson, cliNotFound, imagesUnsupported, kindNotConfigured, promptTooLarge, providerError, selfOnly, streamUnsupported, timedOut } from "./errors.js";
import { runOpenAICompatible, streamOpenAICompatible } from "./openaiCompatibleTarget.js";
import { MODE_BY_PROVIDER, runProvider, type ProviderTargetDeps } from "./providerTarget.js";
import { LimiterTimeoutError, makeLimiter } from "./limiter.js";

export interface KindDeps {
  kinds: KindsConfig;
  selfMode: boolean;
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
  fallbackOccurred: false;
  kind: Kind;
}

// One limiter per kind target, built on first use so concurrency is shared across requests.
// Keyed by the target object, so a different config (tests) gets its own limiter.
const limiters = new WeakMap<object, ReturnType<typeof makeLimiter>>();
function limiterFor(target: CliTarget | OpenAICompatibleTarget) {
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

/** Resolves the kind's target from config and runs it. Throws KindError for every failure; never tries a second target. */
export async function runKind(kind: Kind, req: KindRequest, deps: KindDeps): Promise<KindResponse> {
  const target = getKindTarget(deps.kinds, kind);
  if (!target) throw kindNotConfigured(kind);
  switch (target.type) {
    case "cli":
      return runCliKind(kind, target, req, deps);
    case "openai-compatible":
      return runOpenAICompatibleLimited(kind, target, req, deps.fetchImpl);
    case "provider":
      return runProvider(kind, target, req, req.timeoutMs ?? target.timeoutMs, deps);
  }
}

/** Streams a kind from a target that can stream. CLI targets and providers without `stream()` throw. */
export async function* streamKind(
  kind: Kind,
  req: KindRequest,
  deps: KindDeps,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const target = getKindTarget(deps.kinds, kind);
  if (!target) throw kindNotConfigured(kind);
  if (target.type === "cli") {
    if (!deps.selfMode) throw selfOnly(kind, target.cli);
    throw streamUnsupported(kind, `the ${target.cli} CLI`);
  }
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
