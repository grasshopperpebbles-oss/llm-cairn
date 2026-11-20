import type { Request, Response, NextFunction } from "express";

/**
 * One line per authenticated request, written when the response finishes:
 * `[request] POST /v1/complete 200 caller=reports 12ms`. Mount it after serviceAuth so a caller name exists.
 * It logs the method, the path without its query string, the status, the caller name and the duration. It never
 * logs a key, a header or a body. Requests refused by serviceAuth (401) never reach it.
 */
export function makeRequestLog(write: (line: string) => void = console.info) {
  return function requestLog(req: Request, res: Response, next: NextFunction): void {
    const started = Date.now();
    const path = req.originalUrl.split("?")[0];
    res.on("finish", () => {
      write(`[request] ${req.method} ${path} ${res.statusCode} caller=${res.locals.caller ?? "unknown"} ${Date.now() - started}ms`);
    });
    next();
  };
}
