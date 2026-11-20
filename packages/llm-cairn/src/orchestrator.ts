import type {
  ChatMessage,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ProviderName,
  ResearchRequest,
  ResearchResponse,
  WebSearchRequest,
  WebSearchResponse,
} from "./types.js";
import { selectChain } from "./router/index.js";
import type { ModelRegistry, Policy, RoutingInfo, TaskCategory } from "./router/index.js";
import { nanoid } from "nanoid";
import { supportsStream } from "./streaming/types.js";
import type { ProviderStreamChunk, StreamEvent, StreamUsage } from "./streaming/types.js";
import { parseModelJson, previewText } from "./validation/parseModelJson.js";
import { JsonValidator } from "./validation/validator.js";

export type Mode = "auto" | "mock" | "claude_only" | "gemini_only" | "openai_only" | "router";

export interface OrchestratorRequest {
  system?: string;
  user: string;
  messages?: ChatMessage[];
  mode?: Mode;
  jsonSchema?: unknown;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  timeoutMs?: number;
  task?: TaskCategory;
  policy?: Policy;
}

export interface OrchestratorResponse {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  providerUsed: ProviderName;
  model: string | undefined;
  latencyMs: number;
  attemptCount: number;
  fallbackOccurred: boolean;
  routing?: RoutingInfo;
}

export interface OrchestratorDeps {
  providers: Partial<Record<ProviderName, LLMProvider>>;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
}

export type OrchestratorErrorCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_ERROR"
  | "ALL_PROVIDERS_FAILED"
  | "JSON_VALIDATION_FAILED"
  | "TIMEOUT"
  | "WEB_SEARCH_UNSUPPORTED"
  | "CAPABILITY_UNSUPPORTED"
  | "REQUEST_ABORTED"
  | "UPSTREAM_OVERLOADED"
  | "UPSTREAM_RATE_LIMITED"
  | "UPSTREAM_UNREACHABLE"
  | "UPSTREAM_REJECTED"
  | "NO_SEARCH_PERFORMED";

export class OrchestratorError extends Error {
  override readonly name = "OrchestratorError";
  constructor(
    message: string,
    public readonly code: OrchestratorErrorCode,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

const STRICT_JSON_SUFFIX =
  "\n\nCRITICAL: Return exactly one JSON value that matches the provided schema. " +
  "No markdown code fences, no commentary, no preamble or postamble. " +
  "The response must start with { or [ and end with } or ].";

const JSON_MODE_DEFAULT_MAX_TOKENS = 8192;

/**
 * Cold model load on a local runtime can take longer than the cloud default
 * (30s). The openai-compatible provider already waits 120s for that; Ollama's
 * own fallback is 30s, so the orchestrator has to pass the longer budget in.
 * An explicit request timeout still wins, and a longer operator default is kept.
 */
const LOCAL_COLD_START_MS = 120_000;

type ProviderAttempt = {
  provider: string;
  error: string;
  latencyMs: number;
  details?: unknown;
};

export class Orchestrator {
  constructor(private deps: OrchestratorDeps) {}
  private validator = new JsonValidator();

  private timeoutFor(providerName: ProviderName, requested: number | undefined): number {
    if (typeof requested === "number") return requested;
    if (providerName === "ollama" || providerName === "openai-compatible") {
      return Math.max(this.deps.defaultTimeoutMs, LOCAL_COLD_START_MS);
    }
    return this.deps.defaultTimeoutMs;
  }

  private static readonly RETRYABLE_ROUTER_CODES = new Set<OrchestratorErrorCode>([
    "UPSTREAM_OVERLOADED",
    "UPSTREAM_RATE_LIMITED",
    "UPSTREAM_UNREACHABLE",
    "TIMEOUT",
  ]);

  async complete(req: OrchestratorRequest): Promise<OrchestratorResponse> {
    const mode: Mode = req.mode ?? "auto";

    if (mode === "router") {
      return this.runRouter(req);
    }
    if (mode === "mock") {
      return this.runSingle("mock", req, false, []);
    }
    if (mode === "claude_only") {
      this.requireProvider("anthropic");
      return this.runSingle("anthropic", req, false, []);
    }
    if (mode === "gemini_only") {
      this.requireProvider("gemini");
      return this.runSingle("gemini", req, false, []);
    }
    if (mode === "openai_only") {
      this.requireProvider("openai");
      return this.runSingle("openai", req, false, []);
    }

    // mode === "auto": Gemini first, fall back to Claude on error (OpenAI not in auto chain)
    const hasGemini = Boolean(this.deps.providers.gemini);
    const hasClaude = Boolean(this.deps.providers.anthropic);
    if (!hasGemini && !hasClaude) {
      throw new OrchestratorError(
        "auto mode requires at least one of anthropic or gemini providers",
        "PROVIDER_NOT_CONFIGURED",
        { missingProviders: ["anthropic", "gemini"] }
      );
    }

    const attempts: ProviderAttempt[] = [];
    if (hasGemini) {
      try {
        return await this.runSingle("gemini", req, false, attempts);
      } catch (e: unknown) {
        attempts.push(this.toProviderAttempt("gemini", e));
      }
    }
    if (hasClaude) {
      try {
        return await this.runSingle("anthropic", req, attempts.length > 0, attempts);
      } catch (e: unknown) {
        attempts.push(this.toProviderAttempt("anthropic", e));
      }
    }
    throw new OrchestratorError(
      "All providers in auto mode failed.",
      "ALL_PROVIDERS_FAILED",
      { attempts }
    );
  }

  async *stream(
    req: OrchestratorRequest,
    opts?: { signal?: AbortSignal }
  ): AsyncGenerator<StreamEvent> {
    if (opts?.signal?.aborted) {
      throw new OrchestratorError(
        "Request aborted before streaming started.",
        "REQUEST_ABORTED"
      );
    }

    this.assertStreamModeConfigured(req);
    const candidates = this.resolveStreamCandidates(req).filter(({ provider }) => {
      const configured = this.deps.providers[provider];
      return configured !== undefined && supportsStream(configured);
    });

    if (candidates.length === 0) {
      throw new OrchestratorError(
        "No configured provider selected by this mode supports streaming.",
        "CAPABILITY_UNSUPPORTED",
        { mode: req.mode ?? "auto" }
      );
    }

    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        yield* this.runStreamSingle(candidate.provider, candidate.modelRef, req, opts);
        return;
      } catch (error: unknown) {
        lastError = error;
      }
    }

    throw lastError;
  }

  async research(req: ResearchRequest): Promise<ResearchResponse> {
    const mode: Mode = req.mode ?? "auto";

    if (mode === "router") {
      return this.runRouterResearch(req);
    }
    if (mode === "mock") return this.runSingleResearch("mock", req, false, []);
    if (mode === "claude_only") {
      this.requireProvider("anthropic");
      return this.runSingleResearch("anthropic", req, false, []);
    }
    if (mode === "gemini_only") {
      this.requireProvider("gemini");
      return this.runSingleResearch("gemini", req, false, []);
    }
    if (mode === "openai_only") {
      this.requireProvider("openai");
      return this.runSingleResearch("openai", req, false, []);
    }

    const hasGemini = Boolean(this.deps.providers.gemini);
    const hasClaude = Boolean(this.deps.providers.anthropic);
    if (!hasGemini && !hasClaude) {
      throw new OrchestratorError(
        "auto mode requires at least one of anthropic or gemini providers",
        "PROVIDER_NOT_CONFIGURED",
        { missingProviders: ["anthropic", "gemini"] }
      );
    }

    const attempts: ProviderAttempt[] = [];
    if (hasGemini) {
      try {
        return await this.runSingleResearch("gemini", req, false, attempts);
      } catch (e: unknown) {
        attempts.push(this.toProviderAttempt("gemini", e));
      }
    }
    if (hasClaude) {
      try {
        return await this.runSingleResearch("anthropic", req, attempts.length > 0, attempts);
      } catch (e: unknown) {
        attempts.push(this.toProviderAttempt("anthropic", e));
      }
    }
    throw new OrchestratorError(
      "All providers in auto mode failed for research().",
      "ALL_PROVIDERS_FAILED",
      { attempts }
    );
  }

  private async runRouter(req: OrchestratorRequest): Promise<OrchestratorResponse> {
    const task: TaskCategory = req.task ?? "general";
    const policy: Policy = req.policy ?? "balanced";
    const availableProviders = new Set(Object.keys(this.deps.providers));
    const { chain } = selectChain({
      task, policy, availableProviders,
      registry: this.deps.registry,
      pinnedModelId: req.model,
    });

    if (chain.length === 0) {
      throw new OrchestratorError(
        "Router found no available model for the requested task/policy.",
        "PROVIDER_NOT_CONFIGURED",
        { task, policy }
      );
    }

    const attempts: RoutingInfo["attempts"] = [];
    for (let i = 0; i < chain.length; i++) {
      const entry = chain[i];
      try {
        const resp = await this.runSingle(entry.provider, { ...req, model: entry.modelId }, i > 0, []);
        const routing: RoutingInfo = {
          mode: "router", task, policy,
          selected: { provider: entry.provider, modelId: entry.modelId },
          chainConsidered: chain.map((e) => ({ provider: e.provider, modelId: e.modelId })),
          attempts,
        };
        return { ...resp, routing };
      } catch (e: unknown) {
        if (e instanceof OrchestratorError && Orchestrator.RETRYABLE_ROUTER_CODES.has(e.code)) {
          attempts.push({ provider: entry.provider, modelId: entry.modelId, error: e.message });
          continue;
        }
        throw e;
      }
    }

    throw new OrchestratorError("All routed providers failed.", "ALL_PROVIDERS_FAILED", { attempts });
  }

  /**
   * Which configured providers can actually stream, derived from the objects rather
   * than declared in a list.
   *
   * The capability route reports `streaming` from this. Derived rather
   * than declared, so a provider that gains `stream()` is reported with no edit.
   */
  streamingProviders(): ProviderName[] {
    return (Object.keys(this.deps.providers) as ProviderName[]).filter((name) => {
      const provider = this.deps.providers[name];
      return provider !== undefined && supportsStream(provider);
    });
  }

  private assertStreamModeConfigured(req: OrchestratorRequest): void {
    const mode = req.mode ?? "auto";
    if (mode === "mock") {
      if (!this.deps.providers.mock) {
        throw new OrchestratorError(
          "mock provider is not configured",
          "PROVIDER_NOT_CONFIGURED",
          { missingProvider: "mock" }
        );
      }
      return;
    }
    if (mode === "claude_only") {
      this.requireProvider("anthropic");
      return;
    }
    if (mode === "gemini_only") {
      this.requireProvider("gemini");
      return;
    }
    if (mode === "openai_only") {
      this.requireProvider("openai");
      return;
    }
    if (mode === "auto") {
      if (!this.deps.providers.gemini && !this.deps.providers.anthropic) {
        throw new OrchestratorError(
          "auto mode requires at least one of anthropic or gemini providers",
          "PROVIDER_NOT_CONFIGURED",
          { missingProviders: ["anthropic", "gemini"] }
        );
      }
      return;
    }
    const { chain } = selectChain({
      task: req.task ?? "general",
      policy: req.policy ?? "balanced",
      availableProviders: new Set(Object.keys(this.deps.providers)),
      registry: this.deps.registry,
      pinnedModelId: req.model,
    });
    if (chain.length === 0) {
      throw new OrchestratorError(
        "Router found no available model for the requested task/policy.",
        "PROVIDER_NOT_CONFIGURED",
        { task: req.task ?? "general", policy: req.policy ?? "balanced" }
      );
    }
  }

  private resolveStreamCandidates(
    req: OrchestratorRequest
  ): Array<{ provider: ProviderName; modelRef?: string }> {
    const mode = req.mode ?? "auto";
    if (mode === "router") {
      const { chain } = selectChain({
        task: req.task ?? "general",
        policy: req.policy ?? "balanced",
        availableProviders: new Set(Object.keys(this.deps.providers)),
        registry: this.deps.registry,
        pinnedModelId: req.model,
      });
      return chain.map(({ provider, modelId }) => ({ provider, modelRef: modelId }));
    }
    if (mode === "mock") return [{ provider: "mock", modelRef: req.model }];
    if (mode === "claude_only") return [{ provider: "anthropic", modelRef: req.model }];
    if (mode === "gemini_only") return [{ provider: "gemini", modelRef: req.model }];
    if (mode === "openai_only") return [{ provider: "openai", modelRef: req.model }];

    const candidates: Array<{ provider: ProviderName; modelRef?: string }> = [];
    if (this.deps.providers.gemini) candidates.push({ provider: "gemini", modelRef: req.model });
    if (this.deps.providers.anthropic) {
      candidates.push({ provider: "anthropic", modelRef: req.model });
    }
    return candidates;
  }

  private async *runStreamSingle(
    providerName: ProviderName,
    selectedModelRef: string | undefined,
    req: OrchestratorRequest,
    opts?: { signal?: AbortSignal }
  ): AsyncGenerator<StreamEvent> {
    const provider = this.deps.providers[providerName];
    if (!provider) {
      throw new OrchestratorError(
        `${providerName} provider is not configured`,
        "PROVIDER_NOT_CONFIGURED",
        { missingProvider: providerName }
      );
    }
    if (!supportsStream(provider)) {
      throw new OrchestratorError(
        `${providerName} provider does not support streaming`,
        "CAPABILITY_UNSUPPORTED",
        { provider: providerName }
      );
    }
    if (opts?.signal?.aborted) {
      throw new OrchestratorError(
        "Request aborted before streaming started.",
        "REQUEST_ABORTED"
      );
    }

    const modelRef = selectedModelRef ?? (providerName === "mock" ? "mock-1.0" : providerName);
    const llmReq: LLMRequest = {
      system: req.system,
      user: req.user,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      jsonSchema: req.jsonSchema,
      timeoutMs: this.timeoutFor(providerName, req.timeoutMs),
      model: selectedModelRef,
      signal: opts?.signal,
    };
    let started = false;
    let sequence = 0;
    let emittedDelta = false;
    let finalUsage: StreamUsage | null = null;
    let responseText = "";
    const pendingUsage: ProviderStreamChunk[] = [];

    try {
      for await (const chunk of provider.stream(llmReq)) {
        if (opts?.signal?.aborted) break;
        if (chunk.type === "usage") {
          finalUsage = chunk.usage;
          if (started) yield { type: "usage", usage: chunk.usage };
          else pendingUsage.push(chunk);
          continue;
        }

        if (!started) {
          started = true;
          yield {
            type: "response.start",
            requestId: nanoid(),
            provider: providerName,
            modelRef,
            providerModel: modelRef,
          };
        }
        emittedDelta = true;
        responseText += chunk.text;
        yield { type: "content.delta", sequence: ++sequence, text: chunk.text };
        for (const usageChunk of pendingUsage.splice(0)) {
          if (usageChunk.type === "usage") {
            yield { type: "usage", usage: usageChunk.usage };
          }
        }
      }

      if (opts?.signal?.aborted) {
        if (!started) {
          throw new OrchestratorError(
            "Request aborted before streaming started.",
            "REQUEST_ABORTED"
          );
        }
        yield { type: "response.completed", finishReason: "cancelled", usage: finalUsage };
        return;
      }

      if (!started) {
        started = true;
        yield {
          type: "response.start",
          requestId: nanoid(),
          provider: providerName,
          modelRef,
          providerModel: modelRef,
        };
        for (const usageChunk of pendingUsage) {
          if (usageChunk.type === "usage") {
            yield { type: "usage", usage: usageChunk.usage };
          }
        }
      }

      if (req.jsonSchema) {
        const parsedResult = parseModelJson(responseText);
        if (!parsedResult.ok) {
          throw new OrchestratorError(
            `Model returned invalid JSON (${parsedResult.kind}).`,
            "JSON_VALIDATION_FAILED",
            this.jsonParseErrorDetails(providerName, parsedResult, 1, responseText.length)
          );
        }

        const validation = this.validator.validate(req.jsonSchema, parsedResult.value);
        if (!validation.ok) {
          const preview = previewText(
            typeof parsedResult.value === "object" && parsedResult.value !== null
              ? JSON.stringify(parsedResult.value)
              : responseText,
            800
          );
          throw new OrchestratorError(
            "Model JSON failed schema validation.",
            "JSON_VALIDATION_FAILED",
            this.schemaValidationErrorDetails(
              providerName,
              validation.errors,
              1,
              responseText.length,
              preview
            )
          );
        }
      }

      yield { type: "response.completed", finishReason: "stop", usage: finalUsage };
    } catch (error: unknown) {
      if (opts?.signal?.aborted) {
        if (!started) {
          throw new OrchestratorError(
            "Request aborted before streaming started.",
            "REQUEST_ABORTED"
          );
        }
        yield { type: "response.completed", finishReason: "cancelled", usage: finalUsage };
        return;
      }
      const normalized =
        this.mapUpstreamError(error, providerName) ??
        new OrchestratorError(
          error instanceof Error ? error.message : String(error),
          "PROVIDER_ERROR",
          { provider: providerName }
        );
      if (!started) throw normalized;
      yield {
        type: "response.error",
        error: {
          message: normalized.message,
          code: normalized.code,
          ...(normalized.details !== undefined ? { details: normalized.details } : {}),
        },
        partialOutput: emittedDelta,
      };
    }
  }

  private async runRouterResearch(req: ResearchRequest): Promise<ResearchResponse> {
    const task: TaskCategory = req.task ?? "general";
    const policy: Policy = req.policy ?? "balanced";
    const availableProviders = new Set(Object.keys(this.deps.providers));
    const { chain } = selectChain({
      task, policy, availableProviders, forResearch: true,
      registry: this.deps.registry, pinnedModelId: req.model,
    });

    if (chain.length === 0) {
      throw new OrchestratorError(
        "Router found no web-search-capable model for research.",
        "WEB_SEARCH_UNSUPPORTED",
        { task, policy }
      );
    }

    const attempts: RoutingInfo["attempts"] = [];
    for (let i = 0; i < chain.length; i++) {
      const entry = chain[i];
      try {
        const resp = await this.runSingleResearch(entry.provider, { ...req, model: entry.modelId }, i > 0, []);
        const routing: RoutingInfo = {
          mode: "router", task, policy,
          selected: { provider: entry.provider, modelId: entry.modelId },
          chainConsidered: chain.map((e) => ({ provider: e.provider, modelId: e.modelId })),
          attempts,
        };
        return { ...resp, routing };
      } catch (e: unknown) {
        if (e instanceof OrchestratorError && Orchestrator.RETRYABLE_ROUTER_CODES.has(e.code)) {
          attempts.push({ provider: entry.provider, modelId: entry.modelId, error: e.message });
          continue;
        }
        throw e;
      }
    }

    throw new OrchestratorError("All routed research providers failed.", "ALL_PROVIDERS_FAILED", { attempts });
  }

  private requireProvider(name: "anthropic" | "gemini" | "openai"): void {
    if (!this.deps.providers[name]) {
      throw new OrchestratorError(
        `${name} provider is not configured`,
        "PROVIDER_NOT_CONFIGURED",
        { missingProvider: name }
      );
    }
  }

  private toProviderAttempt(provider: string, e: unknown): ProviderAttempt {
    if (e instanceof OrchestratorError) {
      return {
        provider,
        error: e.message,
        latencyMs: 0,
        ...(e.details !== undefined ? { details: e.details } : {}),
      };
    }
    return { provider, error: e instanceof Error ? e.message : String(e), latencyMs: 0 };
  }

  private logJsonFailure(
    providerName: string,
    attempt: number,
    kind: string,
    outputChars: number,
    preview: string
  ): void {
    console.error(
      `[engine] JSON failure provider=${providerName} attempt=${attempt} kind=${kind} outputChars=${outputChars} preview=${preview}`
    );
  }

  private jsonParseErrorDetails(
    providerName: string,
    parse: Extract<ReturnType<typeof parseModelJson>, { ok: false }>,
    attemptCount: number,
    outputChars: number
  ) {
    return {
      failureKind: parse.kind,
      parseError: parse.parseError,
      responsePreview: parse.rawPreview,
      attemptCount,
      providerUsed: providerName,
      outputChars,
    };
  }

  private schemaValidationErrorDetails(
    providerName: string,
    ajvErrors: unknown,
    attemptCount: number,
    outputChars: number,
    preview: string
  ) {
    return {
      failureKind: "SCHEMA_VALIDATION_ERROR" as const,
      ajvErrors,
      responsePreview: preview,
      attemptCount,
      providerUsed: providerName,
      outputChars,
    };
  }

  private async runSingle(
    providerName: ProviderName,
    req: OrchestratorRequest,
    fallbackOccurred: boolean,
    _attempts: ProviderAttempt[]
  ): Promise<OrchestratorResponse> {
    const provider = this.deps.providers[providerName];
    if (!provider) {
      throw new OrchestratorError(
        `${providerName} provider is not configured`,
        "PROVIDER_NOT_CONFIGURED",
        { missingProvider: providerName }
      );
    }

    const start = Date.now();
    let attemptCount = 0;
    let lastResponseText = "";
    let lastSystemAddition = "";

    for (let attempt = 1; attempt <= 2; attempt++) {
      attemptCount = attempt;
      const timeoutMs = this.timeoutFor(providerName, req.timeoutMs);
      const llmReq: LLMRequest = {
        system: (req.system ?? "") + lastSystemAddition,
        user: req.user,
        messages: req.messages,
        temperature: req.temperature,
        maxTokens: req.maxTokens ?? (req.jsonSchema ? JSON_MODE_DEFAULT_MAX_TOKENS : undefined),
        jsonSchema: req.jsonSchema,
        timeoutMs,
        model: req.model,
      };
      const resp = await this.callProvider(providerName, () => provider.generate(llmReq), timeoutMs);
      lastResponseText = resp.text;

      if (!req.jsonSchema) {
        const latencyMs = Date.now() - start;
        return this.toResponse(resp, providerName, latencyMs, attemptCount, fallbackOccurred);
      }

      const parsedResult = parseModelJson(resp.text);
      if (!parsedResult.ok) {
        this.logJsonFailure(
          providerName,
          attemptCount,
          parsedResult.kind,
          lastResponseText.length,
          parsedResult.rawPreview
        );
        if (attempt === 1) {
          lastSystemAddition = STRICT_JSON_SUFFIX;
          continue;
        }
        throw new OrchestratorError(
          `Model returned invalid JSON (${parsedResult.kind}) after retry.`,
          "JSON_VALIDATION_FAILED",
          this.jsonParseErrorDetails(providerName, parsedResult, attemptCount, lastResponseText.length)
        );
      }
      const parsed = parsedResult.value;

      const v = this.validator.validate(req.jsonSchema, parsed);
      if (!v.ok) {
        const preview = previewText(
          typeof parsed === "object" && parsed !== null ? JSON.stringify(parsed) : lastResponseText,
          800
        );
        this.logJsonFailure(
          providerName,
          attemptCount,
          "SCHEMA_VALIDATION_ERROR",
          lastResponseText.length,
          preview
        );
        if (attempt === 1) {
          lastSystemAddition = STRICT_JSON_SUFFIX;
          continue;
        }
        throw new OrchestratorError(
          "Model JSON failed schema validation after retry.",
          "JSON_VALIDATION_FAILED",
          this.schemaValidationErrorDetails(
            providerName,
            v.errors,
            attemptCount,
            lastResponseText.length,
            preview
          )
        );
      }

      const latencyMs = Date.now() - start;
      return this.toResponse(
        { ...resp, text: JSON.stringify(parsed, null, 2) },
        providerName,
        latencyMs,
        attemptCount,
        fallbackOccurred
      );
    }

    throw new OrchestratorError("Unexpected orchestrator state", "PROVIDER_ERROR");
  }

  private async runSingleResearch(
    providerName: ProviderName,
    req: ResearchRequest,
    fallbackOccurred: boolean,
    _attempts: ProviderAttempt[]
  ): Promise<ResearchResponse> {
    const provider = this.deps.providers[providerName];
    if (!provider) {
      throw new OrchestratorError(
        `${providerName} provider is not configured`,
        "PROVIDER_NOT_CONFIGURED",
        { missingProvider: providerName }
      );
    }
    if (!provider.supportsWebSearch()) {
      throw new OrchestratorError(
        `${providerName} provider does not support webSearch`,
        "WEB_SEARCH_UNSUPPORTED",
        { provider: providerName }
      );
    }

    const start = Date.now();
    let attemptCount = 0;
    let lastSystemAddition = "";
    let lastResponseText = "";

    for (let attempt = 1; attempt <= 2; attempt++) {
      attemptCount = attempt;
      const timeoutMs = this.timeoutFor(providerName, req.timeoutMs);
      const wsReq: WebSearchRequest = {
        system: lastSystemAddition || undefined,
        user: req.goal,
        jsonSchema: req.jsonSchema,
        model: req.model,
        maxSearchCalls: req.maxSearchCalls,
        timeoutMs,
        locale: req.locale,
      };
      const resp: WebSearchResponse = await this.callProvider(
        providerName,
        () => provider.webSearch(wsReq),
        timeoutMs
      );
      lastResponseText = resp.text;

      const parsedResult = parseModelJson(resp.text);
      if (!parsedResult.ok) {
        this.logJsonFailure(providerName, attemptCount, parsedResult.kind, lastResponseText.length, parsedResult.rawPreview);
        if (attempt === 1) {
          lastSystemAddition = STRICT_JSON_SUFFIX;
          continue;
        }
        throw new OrchestratorError(
          `Research model returned invalid JSON (${parsedResult.kind}) after retry.`,
          "JSON_VALIDATION_FAILED",
          this.jsonParseErrorDetails(providerName, parsedResult, attemptCount, lastResponseText.length)
        );
      }
      const parsed = parsedResult.value;

      const v = this.validator.validate(req.jsonSchema, parsed);
      if (!v.ok) {
        const preview = previewText(
          typeof parsed === "object" && parsed !== null ? JSON.stringify(parsed) : lastResponseText,
          800
        );
        this.logJsonFailure(providerName, attemptCount, "SCHEMA_VALIDATION_ERROR", lastResponseText.length, preview);
        if (attempt === 1) {
          lastSystemAddition = STRICT_JSON_SUFFIX;
          continue;
        }
        throw new OrchestratorError(
          "Research JSON failed schema validation after retry.",
          "JSON_VALIDATION_FAILED",
          this.schemaValidationErrorDetails(providerName, v.errors, attemptCount, lastResponseText.length, preview)
        );
      }

      if (resp.searchCallsUsed === 0 && resp.sources.length === 0) {
        throw new OrchestratorError(
          `${providerName} returned a research answer without performing any web searches; result is not grounded.`,
          "NO_SEARCH_PERFORMED",
          {
            provider: providerName,
            searchCallsUsed: resp.searchCallsUsed,
            sourcesCount: resp.sources.length,
            attemptCount,
          }
        );
      }

      return {
        data: parsed,
        sources: resp.sources,
        usage: resp.usage,
        providerUsed: providerName,
        model: resp.model,
        latencyMs: Date.now() - start,
        attemptCount,
        fallbackOccurred,
        searchCallsUsed: resp.searchCallsUsed,
      };
    }

    throw new OrchestratorError("Unexpected research orchestrator state", "PROVIDER_ERROR");
  }

  private toResponse(
    resp: LLMResponse,
    providerName: ProviderName,
    latencyMs: number,
    attemptCount: number,
    fallbackOccurred: boolean
  ): OrchestratorResponse {
    return {
      text: resp.text,
      usage:
        resp.usage && typeof resp.usage.inputTokens === "number" && typeof resp.usage.outputTokens === "number"
          ? { inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens }
          : null,
      providerUsed: providerName,
      model: resp.model,
      latencyMs,
      attemptCount,
      fallbackOccurred,
    };
  }

  private mapUpstreamError(e: unknown, providerName: string): OrchestratorError | null {
    if (e instanceof OrchestratorError) return e;
    const anyErr = e as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    const status =
      typeof anyErr?.status === "number"
        ? anyErr.status
        : typeof anyErr?.statusCode === "number"
          ? anyErr.statusCode
          : undefined;
    const message = typeof anyErr?.message === "string" ? anyErr.message : "";
    const code = typeof anyErr?.code === "string" ? anyErr.code : "";

    const isRateLimited =
      status === 429 || /\b429\b|rate.?limit/i.test(message) || /RATE_LIMIT/i.test(code);
    const isOverloaded =
      status === 529 ||
      status === 503 ||
      status === 502 ||
      /\b(529|503|502)\b|overloaded|UNAVAILABLE|RESOURCE_EXHAUSTED|TEMPORARILY_UNAVAILABLE/i.test(
        message
      ) ||
      /UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(code);

    if (isRateLimited) {
      return new OrchestratorError(
        `${providerName} upstream rate-limited (retry recommended)`,
        "UPSTREAM_RATE_LIMITED",
        { provider: providerName, upstreamStatus: status, upstreamMessage: message.slice(0, 500) }
      );
    }
    if (isOverloaded) {
      return new OrchestratorError(
        `${providerName} upstream overloaded (retry recommended)`,
        "UPSTREAM_OVERLOADED",
        { provider: providerName, upstreamStatus: status, upstreamMessage: message.slice(0, 500) }
      );
    }
    // The provider refused this request as given (e.g. an image Anthropic cannot process, a body too large): the
    // caller's to fix, not a retry and not an engine fault. 401/403 stay unmapped: a bad key is the engine's problem.
    if (status === 400 || status === 413 || status === 422) {
      return new OrchestratorError(
        `${providerName} rejected the request`,
        "UPSTREAM_REJECTED",
        { provider: providerName, upstreamStatus: status, upstreamMessage: message.slice(0, 500) }
      );
    }
    const isUnreachable =
      /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT/i.test(code) ||
      /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|socket hang up/i.test(message) ||
      (e instanceof Error && e.name === "AbortError");
    if (isUnreachable) {
      return new OrchestratorError(
        `${providerName} upstream unreachable (retry recommended)`,
        "UPSTREAM_UNREACHABLE",
        { provider: providerName, upstreamStatus: status, upstreamMessage: message.slice(0, 500) }
      );
    }
    return null;
  }

  private async callProvider<T>(
    providerName: string,
    fn: () => Promise<T>,
    timeoutMs: number
  ): Promise<T> {
    try {
      return await this.withTimeout(fn(), timeoutMs);
    } catch (e: unknown) {
      const mapped = this.mapUpstreamError(e, providerName);
      if (mapped) throw mapped;
      throw e;
    }
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OrchestratorError(`Timed out after ${ms}ms`, "TIMEOUT")),
        ms
      );
    });
    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

}
