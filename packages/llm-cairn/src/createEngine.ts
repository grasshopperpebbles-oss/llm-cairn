import { Orchestrator } from "./orchestrator.js";
import type { LLMProvider } from "./types.js";
import type { OrchestratorRequest, OrchestratorResponse } from "./orchestrator.js";
import type { ResearchRequest, ResearchResponse } from "./types.js";
import type { ModelRegistry } from "./router/index.js";
import { withConfiguredLocalModel } from "./router/registry.js";
import type { StreamEvent } from "./streaming/types.js";

export interface CreateEngineOptions {
  keys: {
    anthropic?: string;
    gemini?: string;
    openai?: string;
    grok?: string;
  };
  /**
   * Any endpoint speaking OpenAI Chat Completions — LM Studio, Ollama's
   * compatibility layer, a self-hosted gateway, another host on the LAN.
   * Omitted means the provider is not configured, not that it defaults
   * somewhere: the endpoint must be named.
   */
  openaiCompatible?: {
    baseURL: string;
    model: string;
    apiKey?: string;
    timeoutMs?: number;
    /**
     * How to request structured output. Compatible servers disagree and fail
     * hard: LM Studio rejects `json_object` with a 400. Defaults to
     * `json_schema`, which is what LM Studio requires.
     */
    jsonMode?: "json_schema" | "json_object" | "prompt";
  };
  defaultTimeoutMs?: number;
  registry?: ModelRegistry;
}

export interface Engine {
  complete(req: OrchestratorRequest): Promise<OrchestratorResponse>;
  research(req: ResearchRequest): Promise<ResearchResponse>;
  stream(
    req: OrchestratorRequest,
    opts?: { signal?: AbortSignal }
  ): AsyncIterable<StreamEvent>;
}

type ProviderSlot = "anthropic" | "gemini" | "openai" | "grok" | "ollama" | "openai-compatible" | "mock";

async function tryImportProvider(
  load: () => Promise<LLMProvider>,
): Promise<LLMProvider | undefined> {
  try {
    return await load();
  } catch {
    // Optional peer package missing outside the monorepo — skip that provider.
    return undefined;
  }
}

export function createEngine(options: CreateEngineOptions): Engine {
  let orchestratorPromise: Promise<Orchestrator> | null = null;

  const buildOrchestrator = async (): Promise<Orchestrator> => {
    const providers: Partial<Record<ProviderSlot, LLMProvider>> = {};

    const mock = await tryImportProvider(async () => {
      const { MockProvider } = await import("@grasshopperpebbles/llm-cairn-provider-mock");
      return new MockProvider() as unknown as LLMProvider;
    });
    if (mock) providers.mock = mock;

    if (options.keys.anthropic) {
      const anthropic = await tryImportProvider(async () => {
        const { AnthropicProvider } = await import("@grasshopperpebbles/llm-cairn-provider-anthropic");
        return new AnthropicProvider({
          apiKey: options.keys.anthropic!,
        }) as unknown as LLMProvider;
      });
      if (anthropic) providers.anthropic = anthropic;
    }

    if (options.keys.gemini) {
      const gemini = await tryImportProvider(async () => {
        const { GeminiProvider } = await import("@grasshopperpebbles/llm-cairn-provider-gemini");
        return new GeminiProvider({
          apiKey: options.keys.gemini!,
        }) as unknown as LLMProvider;
      });
      if (gemini) providers.gemini = gemini;
    }

    if (options.keys.openai) {
      const openai = await tryImportProvider(async () => {
        const { OpenAIProvider } = await import("@grasshopperpebbles/llm-cairn-provider-openai");
        return new OpenAIProvider({
          apiKey: options.keys.openai!,
        }) as unknown as LLMProvider;
      });
      if (openai) providers.openai = openai;
    }

    const ollama = await tryImportProvider(async () => {
      const { OllamaProvider } = await import("@grasshopperpebbles/llm-cairn-provider-ollama");
      return new OllamaProvider({}) as unknown as LLMProvider;
    });
    if (ollama) providers.ollama = ollama;

    if (options.openaiCompatible?.baseURL) {
      const compatible = await tryImportProvider(async () => {
        const { OpenAICompatibleProvider } = await import("@grasshopperpebbles/llm-cairn-provider-openai-compatible");
        return new OpenAICompatibleProvider(options.openaiCompatible!) as unknown as LLMProvider;
      });
      if (compatible) providers["openai-compatible"] = compatible;
    }

    if (options.keys.grok) {
      const grok = await tryImportProvider(async () => {
        const { GrokProvider } = await import("@grasshopperpebbles/llm-cairn-provider-grok");
        return new GrokProvider({
          apiKey: options.keys.grok!,
        }) as unknown as LLMProvider;
      });
      if (grok) providers.grok = grok;
    }

    const configuredModel = options.openaiCompatible?.baseURL
      ? options.openaiCompatible.model
      : undefined;
    return new Orchestrator({
      providers,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
      registry: withConfiguredLocalModel(options.registry, configuredModel),
    });
  };

  const getOrchestrator = (): Promise<Orchestrator> => {
    if (!orchestratorPromise) orchestratorPromise = buildOrchestrator();
    return orchestratorPromise;
  };

  return {
    async complete(req) {
      const o = await getOrchestrator();
      return o.complete(req);
    },
    async research(req) {
      const o = await getOrchestrator();
      return o.research(req);
    },
    async *stream(req, opts) {
      const o = await getOrchestrator();
      yield* o.stream(req, opts);
    },
  };
}
