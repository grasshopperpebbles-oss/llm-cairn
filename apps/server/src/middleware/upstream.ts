import { once } from "node:events";
import type { Request, Response, NextFunction, RequestHandler } from "express";

export interface UpstreamForwardDeps {
  url: string;
  /** True when the upstream is healthy. A markDown() method, when present, is called after a failed connection. */
  probe: (() => Promise<boolean>) & { markDown?: () => void };
  fetchImpl?: typeof fetch;
}

/**
 * Passes a /v1/* request to an upstream llm-cairn while it is healthy, and serves it here (next()) when it is not.
 * Mount after service auth and before the routes; express.json has already read the body, so a JSON body is sent
 * re-serialised. The caller's Authorization goes through as is. Whatever the upstream answers (any status, including
 * 503 ENGINE_BUSY or ENGINE_ACCOUNT_UNAVAILABLE) goes back unchanged and streams as it arrives. Only a failure to get
 * any answer at all falls back to serving locally, and marks the upstream down for the probe's cache period.
 */
export function makeUpstreamForward(deps: UpstreamForwardDeps): RequestHandler {
  const base = deps.url.replace(/\/+$/, "");
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async function upstreamForward(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!(await deps.probe())) {
      next();
      return;
    }

    const headers: Record<string, string> = {};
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
      upstream = await fetchImpl(`${base}${req.originalUrl}`, { method: req.method, headers, body, signal: ac.signal });
    } catch {
      res.off("close", onClose);
      if (ac.signal.aborted) return; // the caller is gone; nothing to answer
      deps.probe.markDown?.();
      next();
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
