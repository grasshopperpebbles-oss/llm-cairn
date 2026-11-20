import type { Request, Response } from "express";
import { z } from "zod";
import { OrchestratorError, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type KeyBundle, type OpenAICompatibleConfig } from "../lib/buildOrchestrator.js";

const researchRequestSchema = z.object({
  goal: z.string().min(1),
  jsonSchema: z.record(z.string(), z.any()),
  mode: z.enum(["auto", "mock", "claude_only", "gemini_only", "openai_only", "router"]).optional(),
  task: z
    .enum(["coding", "architecture", "documentation", "security_review", "summarization", "general"])
    .optional(),
  policy: z.enum(["cost", "latency", "quality", "local_first", "balanced"]).optional(),
  model: z.string().optional(),
  maxSearchCalls: z.number().int().positive().max(20).optional(),
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
  locale: z.string().optional(),
  keys: z
    .object({
      gemini: z.string().optional(),
      anthropic: z.string().optional(),
      openai: z.string().optional(),
      grok: z.string().optional(),
    })
    .optional(),
});

export interface ResearchRouteDeps {
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
  openaiCompatible?: OpenAICompatibleConfig;
}

export function makeResearchRoute(deps: ResearchRouteDeps) {
  return async function researchHandler(req: Request, res: Response): Promise<void> {
    const parsed = researchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_REQUEST",
        details: { issues: parsed.error.issues },
      });
      return;
    }

    const { keys, ...orchestratorReq } = parsed.data;

    try {
      const orchestrator = buildOrchestrator({
        envKeys: deps.envKeys,
        requestKeys: keys,
        defaultTimeoutMs: deps.defaultTimeoutMs,
        registry: deps.registry,
        openaiCompatible: deps.openaiCompatible,
      });
      const result = await orchestrator.research(orchestratorReq);
      res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof OrchestratorError) {
        const statusByCode: Record<string, number> = {
          PROVIDER_NOT_CONFIGURED: 503,
          PROVIDER_ERROR: 502,
          ALL_PROVIDERS_FAILED: 502,
          JSON_VALIDATION_FAILED: 422,
          TIMEOUT: 504,
          WEB_SEARCH_UNSUPPORTED: 501,
          UPSTREAM_OVERLOADED: 503,
          UPSTREAM_RATE_LIMITED: 429,
          UPSTREAM_UNREACHABLE: 503,
          UPSTREAM_REJECTED: 422,
          NO_SEARCH_PERFORMED: 502,
        };
        const status = statusByCode[e.code] ?? 500;
        res.status(status).json({ error: e.message, code: e.code, details: e.details });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      res.status(500).json({ error: msg, code: "INTERNAL_ERROR" });
    }
  };
}
