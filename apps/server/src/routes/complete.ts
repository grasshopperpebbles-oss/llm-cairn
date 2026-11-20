import type { Request, Response } from "express";
import { OrchestratorError, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle, type OpenAICompatibleConfig } from "../lib/buildOrchestrator.js";
import { completeRequestSchema } from "../lib/completeRequestSchema.js";
import { completeAsSelf, type RunClaude } from "../lib/claudeSelf.js";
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
  /** How kind requests spawn a CLI; tests pass a fake. */
  runCli?: RunCli;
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

    if (parsed.data.kind && deps.kinds) {
      const { kind, system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs } = parsed.data;
      try {
        const result = await runKind(kind, { system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs }, {
          kinds: deps.kinds,
          selfMode: res.locals.selfMode === true,
          runCli: deps.runCli,
          fetchImpl: deps.fetchImpl,
          envKeys: deps.envKeys,
          defaultTimeoutMs: deps.defaultTimeoutMs,
        });
        res.status(200).json(result);
      } catch (e: unknown) {
        if (e instanceof KindError) {
          res.status(e.status).json({ error: e.message, code: e.code });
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
        res.status(200).json(await completeAsSelf({ ...orchestratorReq, messages: rest.messages }, deps.runClaude, deps.selfTimeoutMs));
      } catch (e: unknown) {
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
