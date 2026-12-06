import { once } from "node:events";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";

export interface UpstreamForwardDeps {
  url: string;
  /** True when the upstream is healthy. A markDown() method, when present, is called after a failed connection. */
  probe: (() => Promise<boolean>) & { markDown?: () => void };
  fetchImpl?: typeof fetch;
  /** HTTP connection pool for the forward; defaults to one with FORWARD_AGENT_OPTIONS. Tests pass a short timeout. */
  dispatcher?: Dispatcher;
}

/**
 * The forward sets no headers or body timeout of its own. /v1/complete sends no headers until the answer is ready,
 * which can take longer than undici's 300 s default; the upstream's own timeouts end a request, and the caller
 * leaving aborts it.
 */
export const FORWARD_AGENT_OPTIONS = { headersTimeout: 0, bodyTimeout: 0 } as const;

/** Marks a request one llm-cairn sent to another. A request that carries it is never forwarded again. */
export const FORWARDED_HEADER = "x-llm-cairn-forwarded";

/** Errors that mean the upstream could not be reached at all, so the request never ran there. */
const CONNECTION_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
]);

/** True when fetch failed to connect (the code may sit on the error, its cause, or inside an AggregateError). */
function isConnectionFailure(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== "object" || depth > 5) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && CONNECTION_CODES.has(code)) return true;
  if (e instanceof AggregateError && e.errors.some((x) => isConnectionFailure(x, depth + 1))) return true;
  return isConnectionFailure((e as { cause?: unknown }).cause, depth + 1);
}

/**
 * Passes a /v1/* request to an upstream llm-cairn while it is healthy, and serves it here (next()) when it is not.
 * Mount after service auth and before the routes; express.json has already read the body, so a JSON body is sent
 * re-serialised. The caller's Authorization goes through as is. Whatever the upstream answers (any status, including
 * 503 ENGINE_BUSY or ENGINE_ACCOUNT_UNAVAILABLE) goes back unchanged and streams as it arrives. Only a failure to
 * connect at all falls back to serving locally, and marks the upstream down for the probe's cache period; any other
 * failure before the answer is a 502 UPSTREAM_ERROR. Forwarded requests carry FORWARDED_HEADER and are not forwarded
 * again.
 */
export function makeUpstreamForward(deps: UpstreamForwardDeps): RequestHandler {
  const base = deps.url.replace(/\/+$/, "");
  // undici's own fetch with its own Agent, so the pool and the fetch always come from the same undici version.
  const fetchImpl = deps.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
  const dispatcher = deps.dispatcher ?? new Agent(FORWARD_AGENT_OPTIONS);

  return async function upstreamForward(req: Request, res: Response, next: NextFunction): Promise<void> {
    // Already forwarded once (an upstream that points back here, or a chain): serve it here, never loop.
    if (req.header(FORWARDED_HEADER) !== undefined || !(await deps.probe())) {
      next();
      return;
    }

    const headers: Record<string, string> = { [FORWARDED_HEADER]: "1" };
    const auth = req.header("authorization");
    if (auth !== undefined) headers.authorization = auth;
    const serviceKey = req.header("x-service-key");
    if (serviceKey !== undefined) headers["x-service-key"] = serviceKey;
    const contentType = req.header("content-type");
    if (contentType !== undefined) headers["content-type"] = contentType;

    const hasBody = req.method !== "GET" && req.method !== "HEAD" && typeof req.is("application/json") === "string";
    const body = hasBody ? JSON.stringify(req.body ?? {}) : undefined;

    // The caller leaving (before or during the answer) aborts the upstream request.
    const ac = new AbortController();
    const onClose = () => { if (!res.writableFinished) ac.abort(); };
    res.on("close", onClose);

    let upstream: globalThis.Response;
    try {
      const init = { method: req.method, headers, body, signal: ac.signal, dispatcher } as RequestInit;
      upstream = await fetchImpl(`${base}${req.originalUrl}`, init);
    } catch (e) {
      res.off("close", onClose);
      if (ac.signal.aborted) return; // the caller is gone; nothing to answer
      if (isConnectionFailure(e)) {
        // The upstream was never reached: serve here, and skip it for the probe's cache period.
        deps.probe.markDown?.();
        next();
        return;
      }
      // The upstream took the request and then failed (for example a timeout waiting for its answer). It may still
      // be running there, so running it here too would do the work twice: answer the error instead.
      res.status(502).json({ error: `The upstream gateway did not answer: ${e instanceof Error ? e.message : String(e)}`, code: "UPSTREAM_ERROR" });
      return;
    }

    res.status(upstream.status);
    const upstreamType = upstream.headers.get("content-type");
    if (upstreamType) res.setHeader("Content-Type", upstreamType);
    if (!upstream.body) {
      res.end();
      return;
    }
    res.flushHeaders();
    try {
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) await once(res, "drain", { signal: ac.signal });
      }
      res.end();
    } catch {
      // The upstream broke off mid-answer, or the caller left: the status is already sent, so just close.
      res.destroy();
    }
  };
}
