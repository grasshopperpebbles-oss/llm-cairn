import type { Request, Response, NextFunction } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import type { ApiKey } from "../config.js";

export interface ServiceAuthOptions {
  /**
   * Accept the literal key "self" from this machine only, and mark the request
   * with res.locals.selfMode so the route answers it with the local Claude CLI
   * instead of a provider. On by default, development only (LLM_CAIRN_SELF=0 turns
   * it off). "self" is guessable, so it is refused from any other host, and also
   * whenever the request carries X-Forwarded-For, Forwarded or X-Real-IP, even
   * empty: a reverse proxy on this host connects from loopback, so those headers
   * mean the caller is not local. Loopback is judged from the socket address
   * only; Express "trust proxy" is not enabled and req.ip is not used. A request from a browser page is refused
   * too: a non-loopback Origin, a Sec-Fetch-Site other than same-origin or none, or a Host that is not
   * localhost, 127.0.0.1 or [::1] (DNS rebinding) all give 401.
   */
  allowSelf?: boolean;
  /**
   * Extra Host names (lowercase, no port) the "self" Host check accepts besides the loopback names, for callers in a
   * container that reach this machine by the container runtime's name for the host (LLM_CAIRN_SELF_HOSTS). Every other check
   * still applies: the socket must be loopback, no proxy headers, and the Origin must still be a loopback name.
   */
  selfHosts?: string[];
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Hostname of a Host header value or an Origin's authority, port stripped. IPv6 literals keep their brackets. */
function hostnameOf(authority: string): string {
  const a = authority.toLowerCase();
  if (a.startsWith("[")) return a.slice(0, a.indexOf("]") + 1);
  const colon = a.indexOf(":");
  return colon === -1 ? a : a.slice(0, colon);
}

function isLoopbackOrigin(origin: string): boolean {
  const m = /^https?:\/\/([^/?#]+)$/i.exec(origin.trim());
  return m !== null && LOOPBACK_HOSTNAMES.has(hostnameOf(m[1]!)) && /^(\[[^\]]*\]|[^:]*)(:\d+)?$/.test(m[1]!);
}

/**
 * Browser-side checks for the "self" key. A web page the developer visits connects from loopback too, so the socket
 * alone proves nothing: refuse a non-loopback Origin, a Sec-Fetch-Site other than same-origin/none, and a Host that
 * is not a loopback name (DNS rebinding points an attacker's name at 127.0.0.1).
 */
function selfBrowserChecksPass(req: Request, extraHosts: ReadonlySet<string>): boolean {
  const origin = req.header("origin");
  if (origin !== undefined && !isLoopbackOrigin(origin)) return false;
  const site = req.header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const host = req.header("host");
  if (host === undefined) return false;
  const name = hostnameOf(host);
  return LOOPBACK_HOSTNAMES.has(name) || extraHosts.has(name);
}

function callerName(k: ApiKey): string {
  return k.name ?? `key-${createHash("sha256").update(k.key).digest("hex").slice(0, 8)}`;
}

export function makeServiceAuth(keys: ApiKey[], options: ServiceAuthOptions = {}) {
  const usable = keys.filter((k) => k.key.length >= 32);
  const extraSelfHosts = new Set((options.selfHosts ?? []).map((h) => h.toLowerCase()));
  return function serviceAuth(req: Request, res: Response, next: NextFunction): void {
    if (usable.length === 0) {
      res.status(401).json({
        error: "Service authentication is not configured.",
        code: "UNAUTHORIZED",
      });
      return;
    }

    const headerAuth = req.header("authorization") ?? "";
    const headerKey = req.header("x-service-key") ?? "";

    let candidate = "";
    if (headerAuth.toLowerCase().startsWith("bearer ")) {
      candidate = headerAuth.slice("bearer ".length).trim();
    } else if (headerKey) {
      candidate = headerKey.trim();
    }

    if (!candidate) {
      res.status(401).json({
        error: "Missing service key.",
        code: "UNAUTHORIZED",
      });
      return;
    }

    if (candidate === "self") {
      // Header names are lowercased by Node; presence counts even when the value is empty.
      const forwarded = PROXY_HEADERS.some((h) => h in req.headers);
      if (options.allowSelf && !forwarded && LOOPBACK.has(req.socket.remoteAddress ?? "") && selfBrowserChecksPass(req, extraSelfHosts)) {
        res.locals.selfMode = true;
        res.locals.caller = "self";
        next();
        return;
      }
      res.status(401).json({ error: "Invalid service key.", code: "UNAUTHORIZED" });
      return;
    }

    // Compare against every key; never return early on the first match.
    let matched: ApiKey | undefined;
    for (const k of usable) {
      if (constantTimeStringEq(candidate, k.key) && !matched) matched = k;
    }
    if (!matched) {
      res.status(401).json({
        error: "Invalid service key.",
        code: "UNAUTHORIZED",
      });
      return;
    }

    res.locals.caller = callerName(matched);
    next();
  };
}

function constantTimeStringEq(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) {
    // Still do a fixed-length compare to avoid timing leak on length difference.
    timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}
