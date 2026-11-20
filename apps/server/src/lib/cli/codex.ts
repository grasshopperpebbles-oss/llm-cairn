import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flattenMessages } from "../normalizeMessages.js";
import { exitError, type CliAdapter, type CliRequest } from "./adapter.js";

/**
 * codex adapter. Flags come from OpenAI's Codex non-interactive docs (not verified against a live codex install),
 * https://developers.openai.com/codex/noninteractive (redirects to https://learn.chatgpt.com/docs/non-interactive-mode),
 * read 2026-11-09; the page states no Codex version. Documented there:
 *  - `codex exec` runs without the TUI; progress goes to stderr and ONLY the final agent message goes to stdout.
 *  - `--sandbox` defaults to read-only; `--skip-git-repo-check` lifts the git-repo requirement; `--ephemeral` skips
 *    saving session files; the prompt is read from stdin when `-` is given.
 *  - `--model` is passed only when a model is configured. `-i`/`--image` attaches a local image file;
 *    the engine writes each request image to a temp file and passes its path. Tools cannot be disabled,
 *    so read-only sandbox is the restriction used.
 */

const JSON_INSTRUCTION = (schema: unknown) =>
  `Reply with only a JSON value matching this JSON Schema, with no prose and no code fence:\n${JSON.stringify(schema)}`;

function promptOf(req: CliRequest): string {
  const body = req.messages ? flattenMessages(req.messages) : req.user ?? "";
  const withSystem = req.system ? `${req.system}\n\n${body}` : body;
  return req.jsonSchema ? `${withSystem}\n\n${JSON_INSTRUCTION(req.jsonSchema)}` : withSystem;
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** One temp file per image. The caller runs `cleanup` after codex exits. */
export function prepareCodexImages(req: CliRequest): { imagePaths: string[]; cleanup: () => void } {
  const images = (req.messages ?? []).flatMap((m) =>
    typeof m.content === "string" ? [] : m.content.filter((p) => p.type === "image"),
  );
  if (images.length === 0) return { imagePaths: [], cleanup: () => {} };
  const dir = mkdtempSync(join(tmpdir(), "llm-cairn-codex-"));
  const imagePaths = images.map((image, i) => {
    const ext = IMAGE_EXT[image.mediaType] ?? "img";
    const path = join(dir, `${i}.${ext}`);
    writeFileSync(path, Buffer.from(image.data, "base64"));
    return path;
  });
  return { imagePaths, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const codexAdapter: CliAdapter = {
  name: "codex",
  command: "codex",
  supportsImages: true,
  prepare: prepareCodexImages,
  buildArgs(req, imagePaths = []) {
    const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral"];
    if (req.model) args.push("--model", req.model);
    for (const path of imagePaths) args.push("-i", path);
    args.push("-");
    return args;
  },
  buildStdin: promptOf,
  parseOutput(raw, _req, exit) {
    // stdout is the final message only, so a failed run's partial stdout must never pass as the answer.
    if (exit && exit.code !== 0) throw exitError("codex", exit);
    const text = raw.trim();
    if (!text) throw new Error("codex printed no final message");
    return { text, usage: null };
  },
};
