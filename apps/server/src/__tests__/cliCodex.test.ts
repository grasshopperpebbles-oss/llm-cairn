import { existsSync, readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { codexAdapter } from "../lib/cli/codex.js";

describe("codexAdapter", () => {
  it("declares its identity and accepts images via -i", () => {
    expect(codexAdapter).toMatchObject({ name: "codex", command: "codex", supportsImages: true });
    expect(codexAdapter.maxArgPromptChars).toBeUndefined();
  });

  it("buildArgs uses codex exec non-interactively, read-only, ephemeral, prompt on stdin", () => {
    expect(codexAdapter.buildArgs({ user: "x" })).toEqual(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-"]);
    expect(codexAdapter.buildArgs({ user: "x", model: "gpt-5" })).toEqual(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--model", "gpt-5", "-"]);
  });

  it("prepare writes each image to a temp file and buildArgs passes -i before the stdin marker", () => {
    const png = Buffer.from("png-bytes");
    const prepared = codexAdapter.prepare!({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image", mediaType: "image/png", data: png.toString("base64") },
        ],
      }],
    });
    expect(prepared.imagePaths).toHaveLength(1);
    expect(prepared.imagePaths[0]).toMatch(/\.png$/);
    expect(readFileSync(prepared.imagePaths[0]).equals(png)).toBe(true);
    expect(codexAdapter.buildArgs({ user: "what is this" }, prepared.imagePaths)).toEqual([
      "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-i", prepared.imagePaths[0], "-",
    ]);
    prepared.cleanup();
    expect(existsSync(prepared.imagePaths[0])).toBe(false);
  });

  it("buildStdin is system + user, with the JSON instruction when a schema is set", () => {
    expect(codexAdapter.buildStdin({ system: "Be terse.", user: "hi" })).toBe("Be terse.\n\nhi");
    expect(codexAdapter.buildStdin({ user: "hi", jsonSchema: { a: 1 } })).toContain('no code fence:\n{"a":1}');
  });

  it("parseOutput takes stdout (the final message only) as the text", () => {
    expect(codexAdapter.parseOutput("ok\n", {})).toEqual({ text: "ok", usage: null });
  });

  it("parseOutput throws when codex printed nothing", () => {
    expect(() => codexAdapter.parseOutput("  \n", {})).toThrow(/codex/);
  });

  it("parseOutput rejects a non-zero exit even when stdout has text", () => {
    expect(() => codexAdapter.parseOutput("partial answ", {}, { code: 1, stderr: "stream error" })).toThrow("codex exited 1: stream error");
    expect(codexAdapter.parseOutput("whole answer", {}, { code: 0, stderr: "" })).toEqual({ text: "whole answer", usage: null });
    const long = "banner ".repeat(100) + "ERROR: real cause";
    expect(() => codexAdapter.parseOutput("", {}, { code: 1, stderr: long })).toThrow(/ERROR: real cause$/);
  });
});
