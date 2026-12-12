import { randomUUID } from "node:crypto";
import { OpenAICompatibleProvider, dispatcherTimeouts } from "@grasshopperpebbles/llm-cairn-provider-openai-compatible";
import { Agent, fetch as undiciFetch } from "undici";
import type { StreamEvent } from "@grasshopperpebbles/llm-cairn";
import { stripJsonFence } from "../cli/adapter.js";
import { hasErrorCode } from "../errorCode.js";
import { flattenMessages, hasImages } from "../normalizeMessages.js";
import type { Kind, OpenAICompatibleTarget } from "./config.js";
import { badJson, modelUnavailable, providerError, timedOut, unreachable } from "./errors.js";
import type { KindRequest, KindResponse } from "./runKind.js";

/** Runs a kind on an OpenAI-compatible server (e.g. LM Studio). One call to one target; no retry, no fallback. */
export async function runOpenAICompatible(
  kind: Kind,
  target: OpenAICompatibleTarget,
  req: KindRequest,
  timeoutMs: number,
  fetchImpl?: typeof fetch,
): Promise<KindResponse> {
  const where = `${target.model} at ${target.baseUrl}`;
  const answer = answerTracking(fetchImpl, timeoutMs);

  // Built only from the target: the provider falls back to OPENAI_COMPATIBLE_* env when apiKey or jsonMode are
  // undefined, and those belong to the router's endpoint, not this one. "" means no Authorization header.
  const provider = new OpenAICompatibleProvider({
    baseURL: target.baseUrl,
    model: target.model,
    apiKey: target.apiKey ?? "",
    timeoutMs,
    jsonMode: target.jsonMode ?? "json_schema",
    reasoningEffort: target.reasoningEffort,
    fetchImpl: answer.fetchImpl,
  });

  const started = Date.now();
  let res;
  try {
    res = await provider.generate(compatibleRequest(target, req, timeoutMs));
  } catch (e) {
    failCompatible(kind, target, where, timeoutMs, e, answer.answered());
  }

  let text = res.text;
  if (req.jsonSchema) {
    text = stripJsonFence(text);
    try { JSON.parse(text); } catch { throw badJson(kind, where); }
  }
  const u = res.usage;
  return {
    text,
    usage: typeof u?.inputTokens === "number" && typeof u?.outputTokens === "number" ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens } : null,
    providerUsed: "openai-compatible",
    model: res.model ?? target.model,
    latencyMs: Date.now() - started,
    attemptCount: 1,
    fallbackOccurred: false,
    kind,
  };
}

function compatibleRequest(target: OpenAICompatibleTarget, req: KindRequest, timeoutMs: number, signal?: AbortSignal) {
  const imaged = hasImages(req.messages);
  return {
    system: req.system,
    user: imaged ? req.user ?? "Describe the image." : req.messages ? flattenMessages(req.messages) : req.user ?? "",
    messages: imaged ? req.messages : undefined,
    jsonSchema: req.jsonSchema,
    temperature: req.temperature,
    maxTokens: req.maxTokens,
    timeoutMs,
    model: target.model,
    signal,
  };
}

/** Errors that mean the connection was never made, so the request never reached the target. */
const CONNECT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * Wraps the fetch so the caller knows when the target answered with a 2xx: from then on the request ran there, and
 * no failure may count as "never reached". The provider adds no dispatcher of its own to an injected fetch, so the
 * default path brings the same long-timeout Agent the provider would have used.
 */
function answerTracking(fetchImpl: typeof fetch | undefined, timeoutMs: number): { fetchImpl: typeof fetch; answered: () => boolean } {
  let answered = false;
  const dispatcher = fetchImpl ? undefined : new Agent(dispatcherTimeouts(timeoutMs));
  const base = fetchImpl ?? (undiciFetch as unknown as typeof fetch);
  const tracked = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await base(input, dispatcher ? ({ ...init, dispatcher } as RequestInit) : init);
    if (res.ok) answered = true;
    return res;
  }) as typeof fetch;
  return { fetchImpl: tracked, answered: () => answered };
}

/**
 * Maps a provider failure to a KindError. Only a failure to connect is TARGET_UNREACHABLE, and only a 404 (or a
 * "no such model" answer) is TARGET_MODEL_UNAVAILABLE: both mean the request never ran, so a fallback may run it.
 * Anything else (a reset after the request was sent, a body cut off after a 2xx) is PROVIDER_ERROR and never falls back.
 */
function failCompatible(kind: Kind, target: OpenAICompatibleTarget, where: string, timeoutMs: number, e: unknown, answered: boolean): never {
  const err = e as { name?: string; status?: number; message?: string };
  const message = err?.message ?? String(e);
  if (err?.name === "AbortError" || err?.name === "TimeoutError") throw timedOut(kind, timeoutMs / 1000, where);
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  if (causeCode === "UND_ERR_HEADERS_TIMEOUT" || causeCode === "UND_ERR_BODY_TIMEOUT") throw timedOut(kind, timeoutMs / 1000, where);
  if (answered) throw providerError(kind, where, message);
  if (e instanceof TypeError && hasErrorCode(e, CONNECT_CODES)) throw unreachable(kind, where, `Start the model server at ${target.baseUrl}.`);
  if (err?.status === 404 || (message.includes(target.model) && /not found|no such model/i.test(message))) {
    throw modelUnavailable(kind, target.model, `${target.baseUrl}`);
  }
  throw providerError(kind, where, message);
}

/** Same target as `runOpenAICompatible`, yielding the engine's stream events as deltas arrive. */
export async function* streamOpenAICompatible(
  kind: Kind,
  target: OpenAICompatibleTarget,
  req: KindRequest,
  timeoutMs: number,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const where = `${target.model} at ${target.baseUrl}`;
  // A 2xx answer means the request ran on the target, even before any event is yielded: no fallback after that.
  const answer = answerTracking(fetchImpl, timeoutMs);
  const provider = new OpenAICompatibleProvider({
    baseURL: target.baseUrl,
    model: target.model,
    apiKey: target.apiKey ?? "",
    timeoutMs,
    jsonMode: target.jsonMode ?? "json_schema",
    reasoningEffort: target.reasoningEffort,
    fetchImpl: answer.fetchImpl,
  });
  let started = false;
  let sequence = 0;
  let usage: { inputTokens?: number; outputTokens?: number } | null = null;
  const start = (): StreamEvent => ({
    type: "response.start",
    requestId: randomUUID(),
    provider: "openai-compatible",
    modelRef: target.model,
    providerModel: target.model,
  });
  try {
    for await (const chunk of provider.stream(compatibleRequest(target, req, timeoutMs, signal))) {
      if (chunk.type === "usage") {
        usage = chunk.usage;
        if (started) yield { type: "usage", usage: chunk.usage };
        continue;
      }
      if (!started) {
        started = true;
        yield start();
      }
      yield { type: "content.delta", sequence: ++sequence, text: chunk.text };
    }
    if (!started) yield start();
    yield { type: "response.completed", finishReason: "stop", usage };
  } catch (e) {
    failCompatible(kind, target, where, timeoutMs, e, answer.answered());
  }
}
