/**
 * Vitest wrapper around scripts/packaging-gate.sh (single child process).
 * Keeps the packaging merge gate visible in `pnpm test`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const script = resolve(root, "scripts/packaging-gate.sh");

describe("shared package packaging", () => {
  it(
    "packs engine+mock and imports from ESM and CJS outside the workspace",
    { timeout: 180_000 },
    () => {
      chmodSync(script, 0o755);
      // Prefer the system bash binary; avoid vitest worker spawn quirks on node shims.
      const result = spawnSync("/bin/bash", [script], {
        cwd: root,
        encoding: "utf8",
        env: process.env,
      });
      if (result.status !== 0) {
        throw new Error(
          `packaging-gate.sh failed\nstatus:${result.status}\nerror:${result.error}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      }
      expect(result.stdout).toMatch(/ESM_OK/);
      expect(result.stdout).toMatch(/CJS_OK/);
      expect(result.stdout).toMatch(/PACKAGING_OK/);
    },
  );

  // The gate must locate pnpm rather than assume one absolute path, and when there
  // genuinely is none, say what to install.
  it("reports how to install pnpm rather than naming one hardcoded path", () => {
    const base = mkdtempSync(join(tmpdir(), "packaging-gate-"));
    const home = join(base, "home");
    const bin = join(base, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "node"));

    const result = spawnSync("/bin/bash", [script], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, PNPM_BIN: "" },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm@9.12.0");
    expect(result.stderr).toContain("corepack");
    expect(result.stderr).not.toMatch(/pnpm\.cjs not found at/);
  });
});
