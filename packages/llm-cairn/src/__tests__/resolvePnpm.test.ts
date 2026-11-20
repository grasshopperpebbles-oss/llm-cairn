/**
 * Contract for scripts/resolve-pnpm.sh.
 *
 * The packaging gate must not depend on one fixed pnpm path. Resolution is its own
 * script, and this pins the behaviour that matters: find pnpm wherever it is, and when
 * it genuinely is not there, say so in a way an operator can act on.
 *
 * Each case runs the script with a constructed PATH and HOME so the result describes the
 * script, not the machine it happens to run on. /usr/bin:/bin carries no node, npm, pnpm
 * or corepack, which is what makes that isolation possible.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const script = resolve(root, "scripts/resolve-pnpm.sh");

/** The node running vitest, so the fixtures do not depend on a node being on PATH. */
const nodeBin = process.execPath;

function sandbox(): { home: string; bin: string } {
  const base = mkdtempSync(join(tmpdir(), "resolve-pnpm-"));
  const home = join(base, "home");
  const bin = join(base, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(nodeBin, join(bin, "node"));
  return { home, bin };
}

function run(env: { home: string; bin: string }) {
  return spawnSync("/bin/bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: env.home,
      PATH: `${env.bin}:/usr/bin:/bin`,
      PNPM_BIN: "",
    },
  });
}

/** An executable that stands in for a real pnpm; it only needs to exist and be runnable. */
function fakeExecutable(at: string, version = "9.12.0") {
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(
    at,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\necho "fake pnpm $@"\n`,
  );
  chmodSync(at, 0o755);
}

describe("resolve-pnpm.sh", () => {
  it("resolves a pnpm that is on PATH", () => {
    const env = sandbox();
    const pnpm = join(env.bin, "pnpm");
    fakeExecutable(pnpm);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(pnpm);
  });

  it("resolves a pnpm.cjs install when no pnpm is on PATH", () => {
    const env = sandbox();
    const cjs = join(env.home, ".local/lib/node_modules/pnpm/bin/pnpm.cjs");
    mkdirSync(dirname(cjs), { recursive: true });
    writeFileSync(cjs, "// stand-in for a real pnpm.cjs\n");

    const result = run(env);

    expect(result.status).toBe(0);
    // A .cjs is not executable on its own, so the invocation has to carry a node.
    expect(result.stdout.trim()).toBe(`${join(env.bin, "node")} ${cjs}`);
  });

  it("prefers a pnpm on PATH over a pnpm.cjs found on disk", () => {
    const env = sandbox();
    const pnpm = join(env.bin, "pnpm");
    fakeExecutable(pnpm);
    const cjs = join(env.home, ".local/lib/node_modules/pnpm/bin/pnpm.cjs");
    mkdirSync(dirname(cjs), { recursive: true });
    writeFileSync(cjs, "// stand-in for a real pnpm.cjs\n");

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(pnpm);
  });

  it("honours PNPM_BIN as an explicit override", () => {
    const env = sandbox();
    fakeExecutable(join(env.bin, "pnpm"));
    const override = join(env.home, "custom/pnpm");
    fakeExecutable(override);

    const result = spawnSync("/bin/bash", [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: env.home,
        PATH: `${env.bin}:/usr/bin:/bin`,
        PNPM_BIN: override,
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(override);
  });

  it("warns on stderr when the resolved pnpm is not the declared version", () => {
    const env = sandbox();
    const pnpm = join(env.bin, "pnpm");
    fakeExecutable(pnpm, "10.19.0");

    const result = run(env);

    // A mismatch is worth saying out loud, but it is not a reason to refuse to run:
    // stdout still carries the command, and the exit status is still success.
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(pnpm);
    expect(result.stderr).toContain("10.19.0");
    expect(result.stderr).toContain("9.12.0");
  });

  it("says nothing on stderr when the resolved pnpm matches the declared version", () => {
    const env = sandbox();
    fakeExecutable(join(env.bin, "pnpm"), "9.12.0");

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr.trim()).toBe("");
  });

  // corepack's pnpm shim answers --version differently depending on where it is run:
  // inside a workspace it reports what packageManager declares, outside it reports its
  // own default. A version probe run in the caller's directory therefore describes the
  // caller, not the build — and would warn about a mismatch that will not happen.
  it("probes the version in the workspace, not in the caller's directory", () => {
    const env = sandbox();
    const pnpm = join(env.bin, "pnpm");
    mkdirSync(dirname(pnpm), { recursive: true });
    writeFileSync(
      pnpm,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  if [ "$PWD" = "${root.replace(/\/$/, "")}" ]; then echo "9.12.0"; else echo "99.0.0"; fi
  exit 0
fi
echo "fake pnpm $@"
`,
    );
    chmodSync(pnpm, 0o755);

    const result = spawnSync("/bin/bash", [script], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: env.home,
        PATH: `${env.bin}:/usr/bin:/bin`,
        PNPM_BIN: "",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stderr.trim()).toBe("");
  });

  it("fails with the declared packageManager version when pnpm cannot be found", () => {
    const env = sandbox();

    const result = run(env);

    expect(result.status).not.toBe(0);
    // The message has to name what to install, not just what was missing.
    expect(result.stderr).toContain("pnpm@9.12.0");
    expect(result.stderr).toContain("corepack");
    expect(result.stdout.trim()).toBe("");
  });
});
