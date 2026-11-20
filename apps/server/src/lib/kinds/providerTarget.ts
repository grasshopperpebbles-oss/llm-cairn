import { OrchestratorError, type Mode } from "@grasshopperpebbles/llm-cairn";
import { buildOrchestrator, type BuildOrchestratorArgs, type KeyBundle } from "../buildOrchestrator.js";
import { flattenMessages, hasImages } from "../normalizeMessages.js";
import type { Kind, ProviderTarget } from "./config.js";
import { imagesUnsupported, KindError, providerError, timedOut } from "./errors.js";
import type { KindRequest, KindResponse } from "./runKind.js";

export const MODE_BY_PROVIDER: Record<ProviderTarget["provider"], Mode> = {
  anthropic: "claude_only",
  gemini: "gemini_only",
  openai: "openai_only",
};

// Same table the route uses for orchestrator errors.
const STATUS_BY_CODE: Record<string, number> = {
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

export interface ProviderTargetDeps {
  envKeys: KeyBundle;
  defaultTimeoutMs: number;
  /** Tests inject an orchestrator built over fake providers. */
  buildOrchestratorImpl?: (args: BuildOrchestratorArgs) => ReturnType<typeof buildOrchestrator>;
}

/** Runs a kind on a paid provider API through the orchestrator, pinned to that one provider (single-provider modes never fail over). */
export async function runProvider(
  kind: Kind,
  target: ProviderTarget,
  req: KindRequest,
  timeoutMs: number,
  deps: ProviderTargetDeps,
): Promise<KindResponse> {
  const where = `${target.provider} (${target.model})`;
  if (target.provider !== "anthropic" && hasImages(req.messages)) throw imagesUnsupported(kind, where);

  const orchestrator = (deps.buildOrchestratorImpl ?? buildOrchestrator)({ envKeys: deps.envKeys, defaultTimeoutMs: deps.defaultTimeoutMs });
  try {
    const r = await orchestrator.complete({
      system: req.system,
      // Only the Anthropic provider reads `messages`; the others read `user`. Same as the no-kind route.
      user: req.messages ? flattenMessages(req.messages) : req.user ?? "",
      messages: req.messages,
      jsonSchema: req.jsonSchema,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      mode: MODE_BY_PROVIDER[target.provider],
      model: target.model,
      timeoutMs,
    });
    return {
      text: r.text,
      usage: r.usage,
      providerUsed: target.provider,
      model: r.model ?? target.model,
      latencyMs: r.latencyMs,
      attemptCount: r.attemptCount,
      fallbackOccurred: false,
      kind,
    };
  } catch (e) {
    if (e instanceof OrchestratorError) {
      if (e.code === "TIMEOUT") throw timedOut(kind, timeoutMs / 1000, where);
      const base = providerError(kind, where, e.message);
      throw new KindError(STATUS_BY_CODE[e.code] ?? 500, e.code, base.message);
    }
    throw providerError(kind, where, e instanceof Error ? e.message : String(e));
  }
}
