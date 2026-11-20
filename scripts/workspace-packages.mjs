#!/usr/bin/env node
/**
 * The one place that knows which packages exist.
 *
 * `packages/llm-cairn-provider-*` on disk is the set. The Dockerfile, the packaging
 * gate and the pack smoke derive from it rather than keeping their own lists.
 *
 * Adding a provider should mean creating packages/llm-cairn-provider-<name>/ and nothing else.
 *
 * Usage as a module:  import { engineDir, providerDirs, allDirs, packageNames } from "./workspace-packages.mjs"
 * Usage as a CLI:     node scripts/workspace-packages.mjs --providers | --all | --names | --filters
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packagesDir = join(root, "packages");

/** The engine package every provider depends on. Packed and built first. */
export const engineDir = "llm-cairn";

function isPackage(dir) {
  return existsSync(join(packagesDir, dir, "package.json"));
}

/** Provider package directory names, sorted, derived from disk. */
export function providerDirs() {
  return readdirSync(packagesDir)
    .filter((d) => d.startsWith("llm-cairn-provider-"))
    .filter(isPackage)
    .sort();
}

/**
 * Every installable package, engine first.
 * Order matters: consumers pack and build the engine before the providers that
 * import its types.
 */
export function allDirs() {
  const providers = providerDirs();
  if (!isPackage(engineDir)) {
    throw new Error(`Expected packages/${engineDir}/package.json to exist`);
  }
  return [engineDir, ...providers];
}

/** npm names, in the same order as allDirs(). */
export function packageNames() {
  return allDirs().map((dir) => {
    const pkg = JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
    return pkg.name;
  });
}

/** Read one package's manifest. */
export function readManifest(dir) {
  return JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const mode = process.argv[2] ?? "--all";
  const out = {
    "--providers": () => providerDirs(),
    "--all": () => allDirs(),
    "--names": () => packageNames(),
    "--filters": () => packageNames().map((n) => `--filter ${n}`),
  }[mode];
  if (!out) {
    process.stderr.write(`unknown mode ${mode}\n`);
    process.exit(2);
  }
  process.stdout.write(out().join("\n") + "\n");
}
