import type { ModelEntry, ModelRegistry, Policy, TaskCategory } from "./types.js";
import { DEFAULT_REGISTRY } from "./registry.js";
import { TASK_PROFILES } from "./taskProfiles.js";
import { comparatorFor, QUALITY_ORDER } from "./policies.js";

export interface SelectChainInput {
  task: TaskCategory;
  policy: Policy;
  /** Provider names that are constructed (have a key / are configured). */
  availableProviders: ReadonlySet<string>;
  /** When true, only web-search-capable models are eligible (research path). */
  forResearch?: boolean;
  registry?: ModelRegistry;
  /** Optional per-request pin: promote this modelId to primary if it is a valid candidate. */
  pinnedModelId?: string;
}

export interface SelectChainResult {
  /** Ordered candidates: [0] is the primary, the rest form the failover chain. */
  chain: ModelEntry[];
}

export function selectChain(input: SelectChainInput): SelectChainResult {
  const registry = input.registry ?? DEFAULT_REGISTRY;
  const profile = TASK_PROFILES[input.task];

  const candidates = registry.filter((e) => {
    if (!input.availableProviders.has(e.provider)) return false;
    if (input.forResearch && !e.supportsWebSearch) return false;
    if (!profile.requires.every((cap) => e.capabilities[cap])) return false;
    if (profile.minQuality && QUALITY_ORDER[e.tiers.quality] < QUALITY_ORDER[profile.minQuality]) return false;
    return true;
  });

  candidates.sort(comparatorFor(input.policy));

  if (input.pinnedModelId) {
    const idx = candidates.findIndex((e) => e.modelId === input.pinnedModelId);
    if (idx > 0) {
      const [pinned] = candidates.splice(idx, 1);
      candidates.unshift(pinned);
    }
    // idx === 0: already primary. idx === -1: pin not a valid candidate → ignored.
  }

  return { chain: candidates };
}
