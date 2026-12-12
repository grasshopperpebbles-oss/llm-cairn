import type { Request, Response } from "express";
import { OrchestratorError, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle, type OpenAICompatibleConfig } from "../lib/buildOrchestrator.js";
import { completeRequestSchema } from "../lib/completeRequestSchema.js";
import { completeAsSelf, type RunClaude } from "../lib/claudeSelf.js";
import { ClaudeAccountError } from "../lib/cli/claudeAccount.js";
import { CliBusyError, type CliSlots } from "../lib/cli/cliSlots.js";
import type { RunCli } from "../lib/cli/adapter.js";
import type { KindsConfig } from "../lib/kinds/config.js";
import { KindError } from "../lib/kinds/errors.js";
import { runKind } from "../lib/kinds/runKind.js";
import { flattenMessages, hasImages } from "../lib/normalizeMessages.js";

export interface CompleteRouteDeps {
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
  openaiCompatible?: OpenAICompatibleConfig;
  /** How the "self" key runs the local claude CLI; tests pass a fake. */
  runClaude?: RunClaude;
  /** Default timeout for a "self" request that carries none (config.selfTimeoutMs). */
  selfTimeoutMs?: number;
  /** Job kinds config (LLM_KINDS_PATH); absent means kind requests get 503. */
  kinds?: KindsConfig;
  /**
   * LLM_CAIRN_BLOCK_LIVE_API=1: a kind never falls back to a paid target. The live-API guard judges only the requested
   * kind. Required, so a wiring that leaves it out fails to compile instead of allowing paid fallbacks.
   */
  blockPaid: boolean;
  /** How kind requests spawn a CLI; tests pass a fake. */
  runCli?: RunCli;
  /** Shared limit on CLI processes (LLM_CAIRN_MAX_CLI); absent means unlimited. */
  cliSlots?: CliSlots;
  /** HTTP client for openai-compatible kind targets; tests pass a fake. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export function makeCompleteRoute(deps: CompleteRouteDeps) {
  return async function completeHandler(req: Request, res: Response): Promise<void> {
    const parsed = completeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_REQUEST",
        details: { issues: parsed.error.issues },
      });
      return;
    }

    if (parsed.data.kind && !deps.kinds) {
      res.status(503).json({
        error: "Job kinds are not configured on this engine. Set LLM_KINDS_PATH.",
        code: "KINDS_NOT_CONFIGURED",
      });
      return;
    }

    // One controller per request: aborted when the caller leaves before the answer is written.
    const abortController = new AbortController();
    const signal = abortController.signal;
    const onClose = () => { if (!res.writableFinished) abortController.abort(); };
    res.once("close", onClose);

    if (parsed.data.kind && deps.kinds) {
      const { kind, system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs } = parsed.data;
      try {
        const result = await runKind(kind, { system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs }, {
          kinds: deps.kinds,
          selfMode: res.locals.selfMode === true,
          blockPaid: deps.blockPaid,
          runCli: deps.runCli,
          cliSlots: deps.cliSlots,
          signal,
          fetchImpl: deps.fetchImpl,
          envKeys: deps.envKeys,
          defaultTimeoutMs: deps.defaultTimeoutMs,
        });
        if (signal.aborted) return;
        res.status(200).json(result);
      } catch (e: unknown) {
        if (signal.aborted) return;
        if (e instanceof KindError) {
          res.status(e.status).json({ error: e.message, code: e.code, ...(e.details ? { details: e.details } : {}) });
        } else {
          res.status(500).json({ error: e instanceof Error ? e.message : String(e), code: "INTERNAL_ERROR" });
        }
      }
      return;
    }

    const { keys, ...rest } = parsed.data;
    // The self path (the local claude CLI) reads images too; providers other than Claude don't.
    if (hasImages(rest.messages) && rest.mode !== "claude_only") {
      res.status(400).json({ error: "Images need mode claude_only", code: "IMAGES_UNSUPPORTED" });
      return;
    }
    const orchestratorReq = { ...rest, user: rest.messages ? flattenMessages(rest.messages) : rest.user! };

    // mock is answered by the mock provider even for the self key, never by the CLI.
    if (res.locals.selfMode === true && rest.mode !== "mock") {
      try {
        const deadline = Date.now() + (rest.timeoutMs ?? deps.selfTimeoutMs ?? 60_000);
        // The time spent waiting for a slot comes out of the request's budget, as it does for kinds.
        const run = () => completeAsSelf({ ...orchestratorReq, messages: rest.messages, timeoutMs: Math.max(1, deadline - Date.now()) }, deps.runClaude, deps.selfTimeoutMs, signal);
        res.status(200).json(await (deps.cliSlots ? deps.cliSlots(deadline, run, signal) : run()));
      } catch (e: unknown) {
        if (signal.aborted) return;
        if (e instanceof CliBusyError) {
          res.status(503).json({ error: e.message, code: "ENGINE_BUSY" });
          return;
        }
        if (e instanceof ClaudeAccountError) {
          res.status(503).json({ error: e.message, code: "ENGINE_ACCOUNT_UNAVAILABLE", details: { reason: e.reason } });
          return;
        }
        res.status(502).json({ error: e instanceof Error ? e.message : String(e), code: "PROVIDER_ERROR" });
      }
      return;
    }

    try {
      const orchestrator = buildOrchestrator({
        envKeys: deps.envKeys,
        requestKeys: keys,
        defaultTimeoutMs: deps.defaultTimeoutMs,
        registry: deps.registry,
        openaiCompatible: deps.openaiCompatible,
      });
      const result = await orchestrator.complete(orchestratorReq);
      res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof OrchestratorError) {
        const statusByCode: Record<string, number> = {
          PROVIDER_NOT_CONFIGURED: 503,
          PROVIDER_ERROR: 502,
          ALL_PROVIDERS_FAILED: 502,
          JSON_VALIDATION_FAILED: 422,
          TIMEOUT: 504,
          UPSTREAM_OVERLOADED: 503,
          UPSTREAM_RATE_LIMITED: 429,
          UPSTREAM_UNREACHABLE: 503,
          UPSTREAM_REJECTED: 422,
        };
        const status = statusByCode[e.code] ?? 500;
        res.status(status).json({
          error: e.message,
          code: e.code,
          details: e.details,
        });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      res.status(500).json({
        error: msg,
        code: "INTERNAL_ERROR",
      });
    }
  };
}
