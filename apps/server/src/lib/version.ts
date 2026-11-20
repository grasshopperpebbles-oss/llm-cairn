import { readFileSync } from "node:fs";

/** This package's own version. package.json sits two levels above both src/lib and dist/lib, so one path serves tests, the image and an npm install. */
export function readServerVersion(): string {
  const path = new URL("../../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version === "") throw new Error("apps/server/package.json has no version.");
  return pkg.version;
}
