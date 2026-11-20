import type { Request, Response } from "express";
import { OrchestratorError, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle } from "../lib/buildOrchestrator.js";

export interface ReadyRouteDeps {
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
}

/**
 * Authenticated readiness: deterministic mock completion must succeed.
 * Proves auth, routing, and response serialization without providers or models.
 */
export function makeReadyRoute(deps: ReadyRouteDeps) {
  return async function readyHandler(_req: Request, res: Response): Promise<void> {
    try {
      const orchestrator = buildOrchestrator({
        envKeys: deps.envKeys,
        defaultTimeoutMs: Math.min(deps.defaultTimeoutMs, 10_000),
        registry: deps.registry,
      });
      const result = await orchestrator.complete({
        user: "readiness probe",
        mode: "mock",
      });
      if (typeof result?.text !== "string") {
        res.status(503).json({
          ok: false,
          code: "NOT_READY",
          error: "Mock completion did not return text.",
        });
        return;
      }
      res.status(200).json({
        ok: true,
        ready: true,
        providerUsed: result.providerUsed ?? "mock",
      });
    } catch (e: unknown) {
      if (e instanceof OrchestratorError) {
        res.status(503).json({
          ok: false,
          code: e.code,
          error: e.message,
          details: e.details,
        });
        return;
      }
      res.status(503).json({
        ok: false,
        code: "NOT_READY",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };
}
