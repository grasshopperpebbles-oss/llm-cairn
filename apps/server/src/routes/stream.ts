import type { Request, Response } from "express";
import { OrchestratorError, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle, type OpenAICompatibleConfig } from "../lib/buildOrchestrator.js";
import { completeRequestSchema } from "../lib/completeRequestSchema.js";
import type { RunCli } from "../lib/cli/adapter.js";
import type { KindsConfig } from "../lib/kinds/config.js";
import { KindError } from "../lib/kinds/errors.js";
import { streamKind } from "../lib/kinds/runKind.js";
import type { ProviderTargetDeps } from "../lib/kinds/providerTarget.js";
import { writeSseEvent } from "../lib/sse.js";
import { flattenMessages, hasImages } from "../lib/normalizeMessages.js";

export interface StreamRouteDeps {
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
  openaiCompatible?: OpenAICompatibleConfig;
  /** Job kinds config. Absent means a kind on this route is 503. */
  kinds?: KindsConfig;
  /**
   * LLM_CAIRN_BLOCK_LIVE_API=1: a kind never falls back to a paid target. The live-API guard judges only the requested
   * kind. Required, so a wiring that leaves it out fails to compile instead of allowing paid fallbacks.
   */
  blockPaid: boolean;
  fetchImpl?: typeof fetch;
  runCli?: RunCli;
  buildOrchestratorImpl?: ProviderTargetDeps["buildOrchestratorImpl"];
}

const statusByCode: Record<string, number> = {
  PROVIDER_NOT_CONFIGURED: 503,
  CAPABILITY_UNSUPPORTED: 422,
  REQUEST_ABORTED: 499,
  PROVIDER_ERROR: 502,
  ALL_PROVIDERS_FAILED: 502,
  JSON_VALIDATION_FAILED: 422,
  TIMEOUT: 504,
  UPSTREAM_OVERLOADED: 503,
  UPSTREAM_RATE_LIMITED: 429,
  UPSTREAM_UNREACHABLE: 503,
  UPSTREAM_REJECTED: 422,
};

export function makeStreamRoute(deps: StreamRouteDeps) {
  return async function streamHandler(req: Request, res: Response): Promise<void> {
    const parsed = completeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_REQUEST",
        details: { issues: parsed.error.issues },
      });
      return;
    }

    // The self key has no CLI path on /v1/stream, and the live-API guard passes it. Without this check a plain self
    // request would reach the orchestrator with the environment's provider keys.
    if (res.locals.selfMode === true && !parsed.data.kind && parsed.data.mode !== "mock") {
      res.status(400).json({
        error: 'The self key on /v1/stream needs a "kind" or "mode": "mock". It has no claude CLI path here.',
        code: "INVALID_REQUEST",
      });
      return;
    }

    const abortController = new AbortController();
    const abort = () => abortController.abort();
    const abortIncompleteRequest = () => {
      if (req.aborted || !req.complete) abort();
    };
    req.once("close", abortIncompleteRequest);
    res.once("close", abort);
    let started = false;

    if (parsed.data.kind && !deps.kinds) {
      req.off("close", abortIncompleteRequest);
      res.off("close", abort);
      res.status(503).json({
        error: "Job kinds are not configured on this engine. Set LLM_KINDS_PATH.",
        code: "KINDS_NOT_CONFIGURED",
      });
      return;
    }

    if (parsed.data.kind && deps.kinds) {
      const { kind, system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs } = parsed.data;
      try {
        for await (const event of streamKind(kind, { system, user, messages, jsonSchema, temperature, maxTokens, timeoutMs }, {
          kinds: deps.kinds,
          selfMode: res.locals.selfMode === true,
          blockPaid: deps.blockPaid,
          runCli: deps.runCli,
          fetchImpl: deps.fetchImpl,
          envKeys: deps.envKeys,
          defaultTimeoutMs: deps.defaultTimeoutMs,
          buildOrchestratorImpl: deps.buildOrchestratorImpl,
        }, abortController.signal)) {
          if (!started) {
            started = true;
            res.status(200);
            res.set({
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
          }
          const accepted = await writeSseEvent(res, event.type, event);
          if (!accepted || res.destroyed || res.writableEnded) break;
        }
        if (!res.writableEnded) res.end();
      } catch (error: unknown) {
        if (started || res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof KindError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(500).json({
          error: error instanceof Error ? error.message : String(error),
          code: "INTERNAL_ERROR",
        });
      } finally {
        req.off("close", abortIncompleteRequest);
        res.off("close", abort);
      }
      return;
    }

    if (hasImages(parsed.data.messages)) {
      req.off("close", abortIncompleteRequest);
      res.off("close", abort);
      res.status(400).json({ error: "Images are not supported when streaming", code: "IMAGES_UNSUPPORTED" });
      return;
    }

    try {
      const { keys, messages, user, ...restReq } = parsed.data;
      const orchestratorReq = { ...restReq, user: messages ? flattenMessages(messages) : user! };
      const orchestrator = buildOrchestrator({
        envKeys: deps.envKeys,
        requestKeys: keys,
        defaultTimeoutMs: deps.defaultTimeoutMs,
        registry: deps.registry,
        openaiCompatible: deps.openaiCompatible,
      });

      for await (const event of orchestrator.stream(orchestratorReq, {
        signal: abortController.signal,
      })) {
        if (!started) {
          started = true;
          res.status(200);
          res.set({
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
        }
        const accepted = await writeSseEvent(res, event.type, event);
        if (!accepted || res.destroyed || res.writableEnded) break;
      }

      if (!res.writableEnded) {
        res.end();
      }
    } catch (error: unknown) {
      if (started || res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      if (error instanceof OrchestratorError) {
        res.status(statusByCode[error.code] ?? 500).json({
          error: error.message,
          code: error.code,
          details: error.details,
        });
        return;
      }

      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
        code: "INTERNAL_ERROR",
      });
    } finally {
      req.off("close", abortIncompleteRequest);
      res.off("close", abort);
    }
  };
}
