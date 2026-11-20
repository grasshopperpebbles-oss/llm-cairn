#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Path of the env file to load: the value after `--env-file`, else `<cwd>/.env`
 * when it exists, else undefined. A missing explicit file is an error.
 */
export function resolveEnvFile(argv: string[], cwd: string): string | undefined {
  const i = argv.indexOf("--env-file");
  if (i !== -1) {
    const value = argv[i + 1];
    if (!value) throw new Error("--env-file requires a path");
    const path = resolve(cwd, value);
    if (!existsSync(path)) throw new Error(`env file not found: ${path}`);
    return path;
  }
  const fallback = resolve(cwd, ".env");
  return existsSync(fallback) ? fallback : undefined;
}

async function main(): Promise<void> {
  let envFile: string | undefined;
  try {
    envFile = resolveEnvFile(process.argv.slice(2), process.cwd());
  } catch (e) {
    console.error(`[fatal] ${(e as Error).message}`);
    process.exit(1);
  }
  if (envFile) process.loadEnvFile(envFile);
  // server.ts reads config and listens at import, so it loads only after the env file.
  await import("./server.js");
}

// Run only as the entry point (the bin is a symlink, so compare real paths).
const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  void main();
}
