// prepack step: copies the repository LICENSE and NOTICE into the package being packed, so every published
// tarball carries them (Apache-2.0 section 4). The copies are gitignored; the root files stay the only source.
import { copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
for (const name of ["LICENSE", "NOTICE"]) copyFileSync(resolve(root, name), resolve(process.cwd(), name));
