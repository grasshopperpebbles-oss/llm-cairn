import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveEnvFile } from "../cli.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "cairn-cli-"));
}

describe("resolveEnvFile", () => {
  it("explicit --env-file wins over ./.env", () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env"), "A=1\n");
    writeFileSync(join(cwd, "other.env"), "B=2\n");
    expect(resolveEnvFile(["--env-file", "other.env"], cwd)).toBe(join(cwd, "other.env"));
  });

  it("falls back to ./.env when present", () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env"), "A=1\n");
    expect(resolveEnvFile([], cwd)).toBe(join(cwd, ".env"));
  });

  it("returns undefined when neither exists", () => {
    expect(resolveEnvFile([], scratch())).toBeUndefined();
  });

  it("throws naming the path when the explicit file is missing", () => {
    const cwd = scratch();
    expect(() => resolveEnvFile(["--env-file", "nope.env"], cwd)).toThrow(join(cwd, "nope.env"));
  });

  it("throws when --env-file has no value", () => {
    expect(() => resolveEnvFile(["--env-file"], scratch())).toThrow(/--env-file/);
  });
});
