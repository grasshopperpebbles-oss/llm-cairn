import type { Request, Response, NextFunction } from "express";
import { getKindTarget, isPaidTarget, KIND_NAME_PATTERN, type Kind, type KindsConfig } from "../lib/kinds/config.js";

/** The one line a caller sees when it tries to reach a paid provider while the guard is on. */
export const LIVE_API_BLOCKED_MESSAGE = "Live provider API use is blocked on this gateway (LLM_CAIRN_BLOCK_LIVE_API=1).";

const CLOUD_KEY_FIELDS = ["anthropic", "gemini", "openai", "grok"] as const;

/** A cloud key in the body can be billed on failover, the same as one in the environment. */
export function requestCarriesCloudKey(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const keys = (body as { keys?: unknown }).keys;
  if (!keys || typeof keys !== "object") return false;
  return CLOUD_KEY_FIELDS.some((field) => {
    const value = (keys as Record<string, unknown>)[field];
    return typeof value === "string" && value.length > 0;
  });
}

function requestedKind(body: unknown): Kind | undefined {
  const kind = body && typeof body === "object" ? (body as { kind?: unknown }).kind : undefined;
  return typeof kind === "string" && KIND_NAME_PATTERN.test(kind) ? kind : undefined;
}

/**
 * Runs after serviceAuth on every route that can reach a provider. The "self" key runs the local claude CLI on the
 * caller's own subscription; a request on a real key would be billed to a provider API, so when the guard is on
 * (LLM_CAIRN_BLOCK_LIVE_API=1, allowLive false) it is refused. Mock mode never reaches a provider and passes.
 *
 * Router mode with no cloud key stays on Ollama and the configured local model. Those are not paid APIs. A cloud key
 * in the environment or in the body can be reached by failover, so that request stays blocked. So does an
 * OPENAI_COMPATIBLE_* endpoint that counts as paid (an apiKey or a non-local host, the same rule kinds use):
 * the router prefers it as its local model, so `paidCompatibleReason` (why it counts as paid) also blocks router.
 *
 * A kind request is judged by the target its kind resolves to in the kinds file, never by key, mode or keys:
 * a paid target is refused for every key, self included, when the guard is on. Paid means every `provider`
 * target, and an `openai-compatible` target with an apiKey or a host that is not local (see isPaidTarget).
 * `cli` targets and local, keyless `openai-compatible` targets pass (the route enforces self-only for `cli`).
 * With no kinds file the request passes and the route answers 503.
 * Only the requested kind is judged here; a fallback kind it names is checked when the route runs it (blockPaid).
 *
 * Only a route that runs kinds may judge them (`judgeKinds`). Elsewhere `kind` is just an unknown field: /v1/research
 * strips it and would run the request's `mode`, so passing it there would open a paid path.
 */
export function makeLiveApiGuard(
  allowLive: boolean,
  opts?: { cloudKeysConfigured?: boolean; paidCompatibleReason?: string; kinds?: KindsConfig; judgeKinds?: boolean },
) {
  return function liveApiGuard(req: Request, res: Response, next: NextFunction): void {
    const named = opts?.judgeKinds ? requestedKind(req.body) : undefined;
    // A kind the kinds file does not define is no kind here: it takes the ordinary key rules, and the route answers 503.
    const kind = named && (!opts?.kinds || getKindTarget(opts.kinds, named)) ? named : undefined;
    if (kind) {
      const target = opts?.kinds ? getKindTarget(opts.kinds, kind) : undefined;
      if (target && isPaidTarget(target) && !allowLive) {
        console.error(`${LIVE_API_BLOCKED_MESSAGE} caller=${res.locals.caller ?? "unknown"}`);
        res.status(403).json({ error: LIVE_API_BLOCKED_MESSAGE, code: "LIVE_API_BLOCKED" });
        return;
      }
      next();
      return;
    }
    if (res.locals.selfMode === true || allowLive || req.body?.mode === "mock") {
      next();
      return;
    }
    if (
      req.body?.mode === "router" &&
      !opts?.cloudKeysConfigured &&
      !opts?.paidCompatibleReason &&
      !requestCarriesCloudKey(req.body)
    ) {
      next();
      return;
    }
    console.error(`${LIVE_API_BLOCKED_MESSAGE} caller=${res.locals.caller ?? "unknown"}`);
    res.status(403).json({ error: LIVE_API_BLOCKED_MESSAGE, code: "LIVE_API_BLOCKED" });
  };
}
