import type { ModelEntry, ModelRegistry } from "./types.js";

// Seeded 2026-07-05 from provider docs. Tiers are the routing signal (coarse,
// stable). `numbers` omitted here — reference-only, add per-entry as needed.
export const DEFAULT_REGISTRY: ModelRegistry = [
  // ---- Cloud ----
  {
    id: "anthropic-claude-sonnet", provider: "anthropic", modelId: "claude-sonnet-4-6",
    location: "cloud", tiers: { cost: "premium", latency: "medium", quality: "frontier" },
    capabilities: { code: true, longContext: true, vision: true }, supportsWebSearch: true,
    source: "https://docs.anthropic.com", sourcedAt: "2026-07-05",
  },
  {
    id: "openai-gpt-4-1", provider: "openai", modelId: "gpt-4.1",
    location: "cloud", tiers: { cost: "standard", latency: "fast", quality: "strong" },
    capabilities: { code: true, longContext: true, vision: true }, supportsWebSearch: true,
    source: "https://platform.openai.com/docs", sourcedAt: "2026-07-05",
  },
  {
    id: "gemini-2-5-flash", provider: "gemini", modelId: "gemini-2.5-flash",
    location: "cloud", tiers: { cost: "cheap", latency: "fast", quality: "strong" },
    capabilities: { code: true, longContext: true, vision: true }, supportsWebSearch: true,
    source: "https://ai.google.dev/gemini-api/docs", sourcedAt: "2026-07-05",
  },
  {
    id: "grok-4", provider: "grok", modelId: "grok-4",
    location: "cloud", tiers: { cost: "premium", latency: "medium", quality: "frontier" },
    capabilities: { code: true, longContext: true }, supportsWebSearch: false,
    source: "https://docs.x.ai", sourcedAt: "2026-07-05",
  },
  // ---- Local (Ollama) — supportsWebSearch: false ----
  // Tuned for a typical local Ollama model set on a machine with about
  // 32 GB of memory. Tiers are deliberately DIFFERENTIATED (not all cheap/strong) so
  // ties don't fall to alphabetical id. `code: true` marks where CODING tasks are
  // meant to route (the two qwen coders locally; all cloud models). deepseek/
  // hermes/gemma can code but are reserved for reasoning/general/fast roles, so
  // coding isn't routed to them. qwen3-coder:30b is the local `frontier`, which
  // lets architecture + security_review run fully local (via local_first) instead
  // of forcing cloud. Practical policy map for that model set:
  //   coding  → cost/latency = qwen2.5-coder:14b (everyday) · quality/local_first = qwen3-coder:30b (heavy)
  //   general/docs/summary → cost/latency = hermes3:8b · local_first = qwen3-coder:30b (best-local)
  //   architecture → cost = qwen3:14b · quality/local_first = qwen3-coder:30b
  // nomic-embed-text is a common local model but is intentionally NOT a registry
  // entry — the router has no embeddings path (no consumer yet).
  {
    id: "ollama-qwen3", provider: "ollama", modelId: "qwen3:14b",
    location: "local", tiers: { cost: "standard", latency: "medium", quality: "strong" },
    capabilities: { code: true, longContext: true }, supportsWebSearch: false,
    source: "https://ollama.com/library/qwen3", sourcedAt: "2026-07-05",
  },
  {
    id: "ollama-qwen-coder-everyday", provider: "ollama", modelId: "qwen2.5-coder:14b",
    location: "local", tiers: { cost: "cheap", latency: "fast", quality: "strong" },
    capabilities: { code: true }, supportsWebSearch: false,
    source: "https://ollama.com/library/qwen2.5-coder", sourcedAt: "2026-07-05",
  },
  {
    id: "ollama-qwen-coder-heavy", provider: "ollama", modelId: "qwen3-coder:30b",
    location: "local", tiers: { cost: "premium", latency: "slow", quality: "frontier" },
    capabilities: { code: true, longContext: true }, supportsWebSearch: false,
    source: "https://ollama.com/library/qwen3-coder", sourcedAt: "2026-07-05",
  },
  {
    id: "ollama-deepseek", provider: "ollama", modelId: "deepseek-r1:8b",
    location: "local", tiers: { cost: "standard", latency: "slow", quality: "strong" },
    capabilities: { longContext: true }, supportsWebSearch: false,
    source: "https://ollama.com/library/deepseek-r1", sourcedAt: "2026-07-05",
  },
  {
    id: "ollama-gemma", provider: "ollama", modelId: "gemma3:4b",
    location: "local", tiers: { cost: "cheap", latency: "fast", quality: "basic" },
    capabilities: {}, supportsWebSearch: false,
    source: "https://ollama.com/library/gemma3", sourcedAt: "2026-07-05",
  },
  {
    id: "ollama-hermes", provider: "ollama", modelId: "hermes3:8b",
    location: "local", tiers: { cost: "cheap", latency: "fast", quality: "strong" },
    capabilities: {}, supportsWebSearch: false,
    source: "https://ollama.com/library/hermes3", sourcedAt: "2026-07-05",
  },
];

// `openai-compatible` is valid in an override but has no DEFAULT_REGISTRY entry:
// which models an endpoint serves is a property of the operator's machine, not of
// this package. When the process is given OPENAI_COMPATIBLE_MODEL and the override
// does not already list this provider, `withConfiguredLocalModel` adds that one
// model at runtime. An override that already names the provider is left alone.
const VALID_PROVIDERS = new Set(["anthropic", "openai", "gemini", "grok", "ollama", "openai-compatible"]);

export const CONFIGURED_LOCAL_ENTRY_ID = "configured-openai-compatible";

/**
 * One registry row for the model the operator named. Tiers are coarse on purpose:
 * `strong` keeps a frontier cloud model ahead on the quality policy, and `code`
 * plus `longContext` lets coding and architecture reach this endpoint. It is not
 * a claim that every configured model is a frontier coder.
 */
export function configuredLocalEntry(modelId: string): ModelEntry {
  return {
    id: CONFIGURED_LOCAL_ENTRY_ID,
    provider: "openai-compatible",
    modelId,
    location: "local",
    tiers: { cost: "cheap", latency: "medium", quality: "strong" },
    capabilities: { code: true, longContext: true },
    supportsWebSearch: false,
    source: "OPENAI_COMPATIBLE_MODEL",
    sourcedAt: "2026-10-30",
  };
}

/**
 * Copy the registry the router will walk, with the configured model included.
 * `undefined` means "use the default"; returning `undefined` here would drop the
 * model again inside `selectChain`. An override that already lists
 * `openai-compatible` is the operator's list and is not rewritten.
 */
export function withConfiguredLocalModel(
  registry: ModelRegistry | undefined,
  modelId: string | undefined,
): ModelRegistry | undefined {
  if (!modelId) return registry;
  const base = registry ?? DEFAULT_REGISTRY;
  if (base.some((entry) => entry.provider === "openai-compatible")) {
    return registry ?? base;
  }
  return [
    configuredLocalEntry(modelId),
    ...base.filter((entry) => entry.id !== CONFIGURED_LOCAL_ENTRY_ID),
  ];
}

/**
 * Validate + normalize an override registry (e.g. parsed from LLM_REGISTRY_PATH).
 * v1 semantics: a provided override REPLACES the default (merge is a v2 seam).
 * Throws on structural problems so misconfig fails loudly at startup.
 */
export function loadRegistry(raw: unknown): ModelRegistry {
  if (!Array.isArray(raw)) throw new Error("registry override must be an array");
  for (const [i, e] of raw.entries()) {
    const entry = e as Partial<ModelEntry>;
    if (typeof entry?.id !== "string" || typeof entry?.modelId !== "string")
      throw new Error(`registry override entry ${i} missing id/modelId`);
    if (!VALID_PROVIDERS.has(String(entry.provider)))
      throw new Error(`registry override entry ${i} has invalid provider "${entry.provider}"`);
  }
  return raw as ModelRegistry;
}
