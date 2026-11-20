import type { TaskCategory, QualityTier, ModelCapabilities } from "./types.js";

export interface TaskProfile {
  /** Capability keys that must be truthy on a candidate. Empty = any model. */
  requires: (keyof ModelCapabilities)[];
  /** Minimum quality tier a candidate must meet, if any. */
  minQuality?: QualityTier;
}

// There is no `text` capability — every model produces text, so text-only
// tasks impose no capability filter and rely on the policy to pick.
export const TASK_PROFILES: Record<TaskCategory, TaskProfile> = {
  coding: { requires: ["code"] },
  architecture: { requires: ["code", "longContext"], minQuality: "strong" },
  documentation: { requires: [] },
  security_review: { requires: ["code"], minQuality: "frontier" },
  summarization: { requires: [] },
  general: { requires: [] },
};
