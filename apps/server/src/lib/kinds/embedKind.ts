import type { Kind, KindsConfig, OpenAICompatibleTarget } from "./config.js";
import { getKindTarget } from "./config.js";
import { KindError, kindNotConfigured, modelUnavailable, providerError, timedOut, unreachable } from "./errors.js";
import { checkRequiredPath, limiterFor } from "./runKind.js";
import { LimiterTimeoutError } from "./limiter.js";
import { hasErrorCode } from "../errorCode.js";

export interface EmbedDeps {
  kinds: KindsConfig;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface EmbedResponse {
  model: string;
  dimensions: number;
  vectors: number[][];
}

const CONNECT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

/** 400: the kind's target is not an embedding server (cli and provider targets cannot embed). */
export const cannotEmbed = (kind: Kind, what: string) =>
  new KindError(400, "KIND_CANNOT_EMBED", `Kind "${kind}" goes to ${what}, which cannot embed. Use a kind with an openai-compatible target.`);

/**
 * Embeds `input` on the kind's openai-compatible target: POST {baseUrl}/embeddings with {model, input}. One call,
 * no fallback (vectors from two different models are not comparable). Honors the target's timeoutMs, maxConcurrency
 * and requiresPath. Throws KindError for every failure.
 */
export async function runEmbed(kind: Kind, input: string[], deps: EmbedDeps): Promise<EmbedResponse> {
  const target = getKindTarget(deps.kinds, kind);
  if (!target) throw kindNotConfigured(kind);
  if (target.type !== "openai-compatible") {
    throw cannotEmbed(kind, target.type === "cli" ? `the ${target.cli} CLI` : `${target.provider} (${target.model})`);
  }
  if (target.requiresPath) await checkRequiredPath(kind, target);

  const timeoutMs = target.timeoutMs;
  const deadline = Date.now() + timeoutMs;
  const where = `${target.model} at ${target.baseUrl}`;
  try {
    return await limiterFor(target)(deadline, () => callEmbeddings(kind, target, input, Math.max(1, deadline - Date.now()), where, deps));
  } catch (e) {
    if (e instanceof LimiterTimeoutError) throw timedOut(kind, timeoutMs / 1000, where);
    throw e;
  }
}

async function callEmbeddings(kind: Kind, target: OpenAICompatibleTarget, input: string[], timeoutMs: number, where: string, deps: EmbedDeps): Promise<EmbedResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
  const doFetch = deps.fetchImpl ?? fetch;
  let res: Response;
  let body: unknown;
  try {
    res = await doFetch(`${target.baseUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}) },
      body: JSON.stringify({ model: target.model, input }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 404) throw modelUnavailable(kind, target.model, target.baseUrl);
      throw providerError(kind, where, `HTTP ${res.status} ${text}`);
    }
    body = await res.json();
  } catch (e) {
    if (e instanceof KindError) throw e;
    const err = e as { name?: string; message?: string };
    if (err?.name === "AbortError" || err?.name === "TimeoutError") {
      if (deps.signal?.aborted) throw new KindError(499, "CLIENT_CLOSED", "The caller left before the embeddings were ready.");
      throw timedOut(kind, timeoutMs / 1000, where);
    }
    if (e instanceof TypeError && hasErrorCode(e, CONNECT_CODES)) throw unreachable(kind, where, `Start the model server at ${target.baseUrl}.`);
    throw providerError(kind, where, err?.message ?? String(e));
  }

  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== input.length) {
    throw providerError(kind, where, `expected ${input.length} embeddings, got ${Array.isArray(data) ? data.length : "none"}`);
  }
  const vectors: (number[] | undefined)[] = new Array(input.length).fill(undefined);
  data.forEach((item: { embedding?: unknown; index?: unknown }, pos) => {
    const idx = typeof item?.index === "number" ? item.index : pos;
    const v = item?.embedding;
    if (!Number.isInteger(idx) || idx < 0 || idx >= input.length || vectors[idx] || !Array.isArray(v) || v.length === 0 || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw providerError(kind, where, "the embeddings answer is malformed");
    }
    vectors[idx] = v as number[];
  });
  const out = vectors as number[][];
  const dimensions = out[0]!.length;
  if (out.some((v) => v.length !== dimensions)) throw providerError(kind, where, "the embeddings differ in length");
  const model = typeof (body as { model?: unknown }).model === "string" ? (body as { model: string }).model : target.model;
  return { model, dimensions, vectors: out };
}
