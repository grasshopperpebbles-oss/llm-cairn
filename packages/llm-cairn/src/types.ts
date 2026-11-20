export type LLMProviderName = "openai" | "anthropic" | "gemini" | "grok" | "ollama" | "openai-compatible" | "mock";
export type ProviderName = LLMProviderName;

export type ChatTextPart = { type: "text"; text: string };
export type ChatImagePart = {
  type: "image";
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
};
export type ChatMessage = {
  role: "user" | "assistant";
  content: string | Array<ChatTextPart | ChatImagePart>;
};

export interface LLMRequest {
  system?: string;
  user: string;
  messages?: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonSchema?: unknown;
  timeoutMs?: number;
  model?: string;
  signal?: AbortSignal;
}

export interface LLMResponse {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  model?: string;
}

export interface ResearchSource {
  url: string;
  title: string;
  snippet?: string;
  accessedAt: string;
  relevance?: number;
}

export interface WebSearchRequest {
  system?: string;
  user: string;
  jsonSchema: unknown;
  model?: string;
  maxSearchCalls?: number;
  timeoutMs?: number;
  locale?: string;
}

export interface WebSearchResponse {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  model: string | undefined;
  sources: ResearchSource[];
  searchCallsUsed: number;
}

export interface LLMProvider {
  name: ProviderName;
  generate(req: LLMRequest): Promise<LLMResponse>;
  webSearch(req: WebSearchRequest): Promise<WebSearchResponse>;
  supportsWebSearch(): boolean;
  stream?(req: LLMRequest): AsyncIterable<
    | { type: "delta"; text: string }
    | { type: "usage"; usage: { inputTokens?: number; outputTokens?: number } }
  >;
}

import type { Mode } from "./orchestrator.js";
import type { Policy, RoutingInfo, TaskCategory } from "./router/index.js";

export interface ResearchRequest {
  goal: string;
  jsonSchema: unknown;
  mode?: Mode;
  model?: string;
  maxSearchCalls?: number;
  timeoutMs?: number;
  locale?: string;
  task?: TaskCategory;
  policy?: Policy;
}

export interface ResearchResponse {
  data: unknown;
  sources: ResearchSource[];
  usage: { inputTokens: number; outputTokens: number } | null;
  providerUsed: ProviderName;
  model: string | undefined;
  latencyMs: number;
  attemptCount: number;
  fallbackOccurred: boolean;
  searchCallsUsed: number;
  routing?: RoutingInfo;
}
