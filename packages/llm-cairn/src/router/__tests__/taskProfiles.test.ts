import { describe, it, expect } from "vitest";
import { TASK_PROFILES } from "../taskProfiles.js";

describe("TASK_PROFILES", () => {
  it("defines a profile for every task category", () => {
    for (const t of ["coding", "architecture", "documentation", "security_review", "summarization", "general"]) {
      expect(TASK_PROFILES[t as keyof typeof TASK_PROFILES]).toBeDefined();
    }
  });
  it("security_review requires frontier-quality code models", () => {
    expect(TASK_PROFILES.security_review.requires).toContain("code");
    expect(TASK_PROFILES.security_review.minQuality).toBe("frontier");
  });
  it("text-only tasks impose no capability requirement", () => {
    expect(TASK_PROFILES.documentation.requires).toEqual([]);
    expect(TASK_PROFILES.summarization.requires).toEqual([]);
    expect(TASK_PROFILES.general.requires).toEqual([]);
  });
});
