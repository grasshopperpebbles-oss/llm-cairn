import type { Policy, ModelEntry, CostTier, LatencyTier, QualityTier } from "./types.js";

export const COST_ORDER: Record<CostTier, number> = { cheap: 0, standard: 1, premium: 2 };
export const LATENCY_ORDER: Record<LatencyTier, number> = { fast: 0, medium: 1, slow: 2 };
export const QUALITY_ORDER: Record<QualityTier, number> = { basic: 0, strong: 1, frontier: 2 };

const byId = (a: ModelEntry, b: ModelEntry) => a.id.localeCompare(b.id);
const cheapest = (a: ModelEntry, b: ModelEntry) => COST_ORDER[a.tiers.cost] - COST_ORDER[b.tiers.cost];
const fastest = (a: ModelEntry, b: ModelEntry) => LATENCY_ORDER[a.tiers.latency] - LATENCY_ORDER[b.tiers.latency];
const bestQuality = (a: ModelEntry, b: ModelEntry) => QUALITY_ORDER[b.tiers.quality] - QUALITY_ORDER[a.tiers.quality];
const localFirst = (a: ModelEntry, b: ModelEntry) =>
  (a.location === "local" ? 0 : 1) - (b.location === "local" ? 0 : 1);
// The operator-named endpoint is the local runtime. The static Ollama fleet is
// failover. Quality still orders that fleet; it must not hide the configured model.
const configuredEndpoint = (a: ModelEntry, b: ModelEntry) =>
  (a.provider === "openai-compatible" ? 0 : 1) - (b.provider === "openai-compatible" ? 0 : 1);

/** Chain comparators, first non-zero wins; always end with `byId` for determinism. */
function chain(...cmps: Array<(a: ModelEntry, b: ModelEntry) => number>) {
  return (a: ModelEntry, b: ModelEntry): number => {
    for (const cmp of cmps) {
      const r = cmp(a, b);
      if (r !== 0) return r;
    }
    return 0;
  };
}

export function comparatorFor(policy: Policy): (a: ModelEntry, b: ModelEntry) => number {
  switch (policy) {
    case "cost": return chain(cheapest, bestQuality, byId);
    case "latency": return chain(fastest, bestQuality, byId);
    case "quality": return chain(bestQuality, cheapest, byId);
    case "local_first": return chain(localFirst, configuredEndpoint, bestQuality, byId);
    case "balanced": return chain(bestQuality, cheapest, fastest, byId);
    default: return chain(bestQuality, cheapest, byId);
  }
}
