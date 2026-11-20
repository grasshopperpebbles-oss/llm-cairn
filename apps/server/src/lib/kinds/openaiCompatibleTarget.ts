import { randomUUID } from "node:crypto";
import { OpenAICompatibleProvider } from "@grasshopperpebbles/llm-cairn-provider-openai-compatible";
import type { StreamEvent } from "@grasshopperpebbles/llm-cairn";
import { stripJsonFence } from "../cli/adapter.js";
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

  // Built only from the target: the provider falls back to OPENAI_COMPATIBLE_* env when apiKey or jsonMode are
  // undefined, and those belong to the router's endpoint, not this one. "" means no Authorization header.
  const provider = new OpenAICompatibleProvider({
    baseURL: target.baseUrl,
    model: target.model,
    apiKey: target.apiKey ?? "",
    timeoutMs,
    jsonMode: target.jsonMode ?? "json_schema",
    reasoningEffort: target.reasoningEffort,
    fetchImpl,
  });

  const started = Date.now();
  let res;
  try {
    res = await provider.generate(compatibleRequest(target, req, timeoutMs));
  } catch (e) {
    failCompatible(kind, target, where, timeoutMs, e);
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

function failCompatible(kind: Kind, target: OpenAICompatibleTarget, where: string, timeoutMs: number, e: unknown): never {
  const err = e as { name?: string; status?: number; message?: string };
  const message = err?.message ?? String(e);
  if (err?.name === "AbortError" || err?.name === "TimeoutError") throw timedOut(kind, timeoutMs / 1000, where);
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  if (causeCode === "UND_ERR_HEADERS_TIMEOUT" || causeCode === "UND_ERR_BODY_TIMEOUT") throw timedOut(kind, timeoutMs / 1000, where);
  if (e instanceof TypeError) throw unreachable(kind, where, `Start the model server at ${target.baseUrl}.`);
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
  const provider = new OpenAICompatibleProvider({
    baseURL: target.baseUrl,
    model: target.model,
    apiKey: target.apiKey ?? "",
    timeoutMs,
    jsonMode: target.jsonMode ?? "json_schema",
    reasoningEffort: target.reasoningEffort,
    fetchImpl,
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
    failCompatible(kind, target, where, timeoutMs, e);
  }
}
