import type {
  ChatMessage,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ProviderStreamChunk,
  WebSearchRequest,
  WebSearchResponse,
} from "@grasshopperpebbles/llm-cairn";
import { Agent, fetch as undiciFetch } from "undici";
import { parseSSE } from "./sse.js";

/**
 * Node's global fetch (undici) gives up waiting for response headers and for body
 * data after 300 s by default. A non-streaming completion from a slow local model
 * sends no headers until it finishes, so a long job died at 300 s no matter what
 * `timeoutMs` said. The dispatcher must wait at least as long as the job; the
 * AbortSignal timeout stays the real limit, hence the margin.
 */
export function dispatcherTimeouts(timeoutMs: number): { headersTimeout: number; bodyTimeout: number } {
  const wait = timeoutMs + 10_000;
  return { headersTimeout: wait, bodyTimeout: wait };
}

function messageHasImage(message: ChatMessage): boolean {
  return typeof message.content !== "string" && message.content.some((part) => part.type === "image");
}

function contentOf(message: ChatMessage): string | Array<Record<string, unknown>> {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } },
  );
}

/**
 * How to ask for structured output. Compatible servers do NOT agree here, and the
 * disagreement is a hard 400 rather than a graceful degrade:
 *
 *   json_schema  LM Studio requires this — it rejects `json_object` outright with
 *                "'response_format.type' must be 'json_schema' or 'text'".
 *                VERIFIED against LM Studio 2026-09-17.
 *   json_object  What Ollama's compatibility layer documents; verified against Ollama.
 *   prompt       Send no `response_format` at all and rely on the schema inlined
 *                in the prompt. The escape hatch for a server that supports
 *                neither.
 */
export type JsonMode = "json_schema" | "json_object" | "prompt";

/**
 * Whether to ask for token usage on a streamed response.
 *
 * Chat Completions omits `usage` from a stream unless the request carries
 * `stream_options: { include_usage: true }`; with it, the server appends a final
 * frame whose `choices` is empty and whose `usage` is populated. Without it, no
 * server sends one — so reading `frame.usage` while never asking made that branch
 * unreachable and left every streamed completion with no token accounting.
 *
 * Defaults to true, VERIFIED against LM Studio and Ollama 2026-09-18. It is an
 * option rather than a constant for the same reason `jsonMode` is: this adapter
 * exists for servers it has not met, and one that rejects an unknown request
 * field with a 400 would lose streaming altogether — a worse outcome than missing
 * usage. Set false for such a server.
 */
export type StreamUsageOption = boolean;

/** Sent as `reasoning_effort` on Chat Completions. Left out entirely when unset, so servers that reject unknown fields are unaffected. */
export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh" | "on";

/**
 * One adapter for any server that speaks the OpenAI Chat Completions wire format
 * at a configurable base URL — LM Studio (`http://127.0.0.1:1234/v1`), Ollama's
 * compatibility layer (`http://127.0.0.1:11434/v1`), a self-hosted gateway, or a
 * hosted endpoint that offers the same shape.
 *
 * Deliberately NOT the Responses API. `llm-cairn-provider-openai` uses
 * `responses.create`, which local servers do not implement; `/chat/completions`
 * is the surface they share. That difference is the whole reason this package
 * exists rather than a `baseURL` argument on the OpenAI provider.
 *
 * `baseURL` and `model` are required. There is no correct default for a portable
 * endpoint — a guess would silently send inference somewhere the operator did not
 * name, so this fails closed at construction instead.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  public readonly name = "openai-compatible" as const;
  private baseURL: string;
  private model: string;
  private apiKey?: string;
  private defaultTimeoutMs: number;
  private jsonMode: JsonMode;
  private streamUsage: boolean;
  private reasoningEffort?: ReasoningEffort;
  private fetchImpl?: typeof fetch;
  private agents = new Map<number, Agent>();

  /** `fetchImpl` replaces global fetch (tests, or a caller with its own HTTP client); read at call time when omitted. */
  constructor(args: { baseURL?: string; model?: string; apiKey?: string; timeoutMs?: number; jsonMode?: JsonMode; streamUsage?: StreamUsageOption; reasoningEffort?: ReasoningEffort; fetchImpl?: typeof fetch }) {
    const baseURL = args.baseURL ?? (process.env.OPENAI_COMPATIBLE_BASE_URL || undefined);
    if (!baseURL) {
      throw new Error(
        "OpenAICompatibleProvider requires a baseURL (or OPENAI_COMPATIBLE_BASE_URL) — e.g. http://127.0.0.1:1234/v1 for LM Studio, http://127.0.0.1:11434/v1 for Ollama."
      );
    }
    const model = args.model ?? (process.env.OPENAI_COMPATIBLE_MODEL || undefined);
    if (!model) {
      throw new Error(
        "OpenAICompatibleProvider requires a model (or OPENAI_COMPATIBLE_MODEL) — the identifier the endpoint serves it under."
      );
    }
    this.baseURL = baseURL.replace(/\/+$/, "");
    this.model = model;
    this.apiKey = args.apiKey ?? (process.env.OPENAI_COMPATIBLE_API_KEY || undefined);
    // Local models are slow in a way cloud endpoints are not: a cold start pays
    // model load before the first token. The 30s used by cloud-facing providers
    // expires during a load that would have succeeded.
    this.defaultTimeoutMs = args.timeoutMs ?? 120_000;
    this.jsonMode = args.jsonMode ?? ((process.env.OPENAI_COMPATIBLE_JSON_MODE || undefined) as JsonMode | undefined) ?? "json_schema";
    this.streamUsage = args.streamUsage ?? process.env.OPENAI_COMPATIBLE_STREAM_USAGE !== "false";
    this.reasoningEffort = args.reasoningEffort;
    this.fetchImpl = args.fetchImpl;
  }

  /** One Agent per timeout value, reused across requests. Not used when `fetchImpl` is injected. */
  private fetchInit(timeoutMs: number): { dispatcher?: Agent } {
    if (this.fetchImpl) return {};
    let agent = this.agents.get(timeoutMs);
    if (!agent) {
      agent = new Agent(dispatcherTimeouts(timeoutMs));
      this.agents.set(timeoutMs, agent);
    }
    return { dispatcher: agent };
  }

  /**
   * The schema is ALWAYS inlined in the prompt, whatever `jsonMode` does. A
   * compatible server that ignores `response_format` entirely still gets the
   * contract, and a weaker local model answers better for having seen it.
   */
  private buildPrompt(req: LLMRequest): { system?: string; user: string; wantsJson: boolean } {
    const wantsJson = Boolean(req.jsonSchema);
    const system = wantsJson
      ? [req.system ?? "", "Respond with a single JSON value only. No markdown fences, no commentary."].filter(Boolean).join("\n")
      : req.system;
    const user = wantsJson
      ? `${req.user}\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`
      : req.user;
    return { system, user, wantsJson };
  }

  /** One request body for both paths, so `stream` cannot drift from `generate`. */
  private requestBody(
    req: LLMRequest,
    opts: { system?: string; user: string; wantsJson: boolean; stream: boolean },
  ): Record<string, unknown> {
    return {
      model: req.model ?? this.model,
      stream: opts.stream,
      // Streaming only. `stream_options` is meaningless on a non-streaming
      // request and some servers reject unknown fields, so it stays behind the
      // flag rather than in the shared body.
      ...(opts.stream && this.streamUsage ? { stream_options: { include_usage: true } } : {}),
      ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
      ...(opts.wantsJson ? this.responseFormat(req.jsonSchema) : {}),
      ...(typeof req.temperature === "number" ? { temperature: req.temperature } : {}),
      ...(typeof req.maxTokens === "number" ? { max_tokens: req.maxTokens } : {}),
      messages: this.chatMessages(req, opts),
    };
  }

  /**
   * Text stays a string. An image becomes an OpenAI `image_url` data URL, which LM Studio
   * and Ollama's compatibility endpoint both accept. The schema instruction is appended
   * when JSON is wanted, so a vision turn still has the contract in the prompt.
   */
  private chatMessages(
    req: LLMRequest,
    opts: { system?: string; user: string; wantsJson: boolean },
  ): unknown[] {
    const system = opts.system ? [{ role: "system", content: opts.system }] : [];
    if (!req.messages?.some((m) => messageHasImage(m))) {
      return [...system, { role: "user", content: opts.user }];
    }
    const messages = req.messages.map((m) => ({ role: m.role, content: contentOf(m) }));
    if (opts.wantsJson && req.jsonSchema) {
      const schemaText = `JSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`;
      const last = messages[messages.length - 1];
      if (last && Array.isArray(last.content)) last.content.push({ type: "text", text: schemaText });
      else if (last && typeof last.content === "string") last.content = `${last.content}\n\n${schemaText}`;
    }
    return [...system, ...messages];
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const { system, user, wantsJson } = this.buildPrompt(req);

    const controller = new AbortController();
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (req.signal) {
      if (req.signal.aborted) controller.abort();
      else req.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    let resp: Response;
    try {
      resp = await (this.fetchImpl ?? (undiciFetch as unknown as typeof fetch))(`${this.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(this.requestBody(req, { system, user, wantsJson, stream: false })),
        signal: controller.signal,
        ...this.fetchInit(timeoutMs),
      } as RequestInit);
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const err: any = new Error(`OpenAI-compatible request failed: ${resp.status} ${text.slice(0, 300)}`);
      err.status = resp.status;
      throw err;
    }

    const data: any = await resp.json();
    const text = String(data?.choices?.[0]?.message?.content ?? "").trim();
    const inputTokens = data?.usage?.prompt_tokens;
    const outputTokens = data?.usage?.completion_tokens;
    const usage =
      typeof inputTokens === "number" && typeof outputTokens === "number"
        ? { inputTokens, outputTokens }
        : undefined;
    return { text, model: data?.model ?? (req.model ?? this.model), usage };
  }

  /**
   * Streaming. Same endpoint and body as `generate`, with `stream: true`,
   * reading the Chat Completions SSE frames as they arrive.
   *
   * Deliberately no JSON handling beyond what `generate` does: the orchestrator
   * buffers deltas and validates against `jsonSchema` before it completes. A partial
   * JSON delta is not this layer's problem.
   */
  async *stream(req: LLMRequest): AsyncIterable<ProviderStreamChunk> {
    const { system, user, wantsJson } = this.buildPrompt(req);

    const controller = new AbortController();
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (req.signal) {
      if (req.signal.aborted) controller.abort();
      else req.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    try {
      const resp = await (this.fetchImpl ?? (undiciFetch as unknown as typeof fetch))(`${this.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(this.requestBody(req, { system, user, wantsJson, stream: true })),
        signal: controller.signal,
        ...this.fetchInit(timeoutMs),
      } as RequestInit);

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const err: any = new Error(`OpenAI-compatible stream failed: ${resp.status} ${text.slice(0, 300)}`);
        err.status = resp.status;
        throw err;
      }
      if (!resp.body) throw new Error("OpenAI-compatible stream failed: response had no body");

      for await (const payload of parseSSE(resp.body as unknown as AsyncIterable<Uint8Array>)) {
        if (req.signal?.aborted) return;

        let frame: any;
        try {
          frame = JSON.parse(payload);
        } catch {
          // A truncated or non-JSON frame must not destroy the rest of the response.
          continue;
        }

        const text = frame?.choices?.[0]?.delta?.content;
        if (typeof text === "string" && text.length > 0) {
          yield { type: "delta", text };
        }

        const inputTokens = frame?.usage?.prompt_tokens;
        const outputTokens = frame?.usage?.completion_tokens;
        if (typeof inputTokens === "number" && typeof outputTokens === "number") {
          yield { type: "usage", usage: { inputTokens, outputTokens } };
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private responseFormat(schema: unknown): Record<string, unknown> {
    if (this.jsonMode === "prompt") return {};
    if (this.jsonMode === "json_object") return { response_format: { type: "json_object" } };
    return {
      response_format: {
        type: "json_schema",
        json_schema: { name: "output", schema, strict: true },
      },
    };
  }

  // An arbitrary compatible endpoint cannot be assumed to ground its answers, and
  // a local model certainly does not. Claiming otherwise would let the router send
  // it an ungrounded research request.
  supportsWebSearch(): boolean {
    return false;
  }

  async webSearch(_req: WebSearchRequest): Promise<WebSearchResponse> {
    throw new Error("OpenAICompatibleProvider does not support web search (a compatible endpoint is not assumed to be grounded).");
  }
}
