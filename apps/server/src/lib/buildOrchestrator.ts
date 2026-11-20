import { Orchestrator, withConfiguredLocalModel, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { AnthropicProvider } from "@grasshopperpebbles/llm-cairn-provider-anthropic";
import { GeminiProvider } from "@grasshopperpebbles/llm-cairn-provider-gemini";
import { OpenAIProvider } from "@grasshopperpebbles/llm-cairn-provider-openai";
import { GrokProvider } from "@grasshopperpebbles/llm-cairn-provider-grok";
import { OllamaProvider } from "@grasshopperpebbles/llm-cairn-provider-ollama";
import { MockProvider } from "@grasshopperpebbles/llm-cairn-provider-mock";
import { OpenAICompatibleProvider } from "@grasshopperpebbles/llm-cairn-provider-openai-compatible";

export interface KeyBundle {
  anthropic?: string;
  gemini?: string;
  openai?: string;
  grok?: string;
}

/**
 * An OpenAI-compatible Chat Completions endpoint: LM Studio, Ollama's
 * compatibility layer, a gateway, another host. Absent means not configured —
 * the provider is not constructed at all, rather than constructed pointing at a
 * guess. These are read from the OPENAI_COMPATIBLE_* environment variables.
 */
export interface OpenAICompatibleConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  jsonMode?: "json_schema" | "json_object" | "prompt";
}

export interface BuildOrchestratorArgs {
  envKeys: KeyBundle;
  requestKeys?: KeyBundle;
  defaultTimeoutMs: number;
  registry?: ModelRegistry;
  openaiCompatible?: OpenAICompatibleConfig;
}

export function buildOrchestrator(args: BuildOrchestratorArgs): Orchestrator {
  const merged: KeyBundle = {
    anthropic: args.requestKeys?.anthropic ?? args.envKeys.anthropic,
    gemini: args.requestKeys?.gemini ?? args.envKeys.gemini,
    openai: args.requestKeys?.openai ?? args.envKeys.openai,
    grok: args.requestKeys?.grok ?? args.envKeys.grok,
  };
  const providers: Record<string, any> = {
    mock: new MockProvider(),
    ollama: new OllamaProvider({}), // local, no key; reachability handled by failover
  };
  if (merged.anthropic) providers.anthropic = new AnthropicProvider({ apiKey: merged.anthropic });
  if (merged.gemini) providers.gemini = new GeminiProvider({ apiKey: merged.gemini });
  if (merged.openai) providers.openai = new OpenAIProvider({ apiKey: merged.openai });
  if (merged.grok) providers.grok = new GrokProvider({ apiKey: merged.grok });

  // Both halves are required; one without the other is a misconfiguration rather
  // than a partial one, so it is skipped loudly-by-absence instead of defaulted.
  const compatible = args.openaiCompatible;
  if (compatible?.baseUrl && compatible?.model) {
    providers["openai-compatible"] = new OpenAICompatibleProvider({
      baseURL: compatible.baseUrl,
      model: compatible.model,
      apiKey: compatible.apiKey,
      jsonMode: compatible.jsonMode,
    });
  }

  return new Orchestrator({
    providers,
    defaultTimeoutMs: args.defaultTimeoutMs,
    registry: compatible?.baseUrl && compatible?.model
      ? withConfiguredLocalModel(args.registry, compatible.model)
      : args.registry,
  });
}
