export type TaskCategory =
  | "coding" | "architecture" | "documentation"
  | "security_review" | "summarization" | "general";

export type Policy = "cost" | "latency" | "quality" | "local_first" | "balanced";

export type CostTier = "cheap" | "standard" | "premium";
export type LatencyTier = "fast" | "medium" | "slow";
export type QualityTier = "basic" | "strong" | "frontier";

export type RouterProviderName = "anthropic" | "openai" | "gemini" | "grok" | "ollama" | "openai-compatible";

export interface ModelCapabilities { code?: boolean; longContext?: boolean; vision?: boolean; }
export interface ModelTiers { cost: CostTier; latency: LatencyTier; quality: QualityTier; }
export interface ModelNumbers { costPer1kInput?: number; costPer1kOutput?: number; p50LatencyMs?: number; }

export interface ModelEntry {
  id: string;
  provider: RouterProviderName;
  modelId: string;
  location: "cloud" | "local";
  tiers: ModelTiers;
  capabilities: ModelCapabilities;
  supportsWebSearch: boolean;
  numbers?: ModelNumbers; // reference/telemetry ONLY — never drives routing
  source: string;
  sourcedAt: string; // ISO date
}

export type ModelRegistry = ModelEntry[];

export interface RoutingInfo {
  mode: "router";
  task: TaskCategory;
  policy: Policy;
  selected: { provider: string; modelId: string };
  chainConsidered: Array<{ provider: string; modelId: string }>;
  attempts: Array<{ provider: string; modelId: string; error: string }>;
}
