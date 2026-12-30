import type { Request, Response } from "express";
import { z } from "zod";
import type { KindsConfig } from "../lib/kinds/config.js";
import { KIND_NAME_PATTERN } from "../lib/kinds/config.js";
import { KindError } from "../lib/kinds/errors.js";
import { runEmbed } from "../lib/kinds/embedKind.js";

/** At most this many characters in one input string, and in all of them together. */
export const MAX_EMBED_INPUT_CHARS = 32_000;
export const MAX_EMBED_TOTAL_CHARS = 256_000;

export const embedRequestSchema = z
  .object({
    kind: z.string().regex(KIND_NAME_PATTERN, "kind must be lowercase letters, digits and dashes"),
    input: z
      .array(z.string().min(1, "each input must be a non-empty string").max(MAX_EMBED_INPUT_CHARS, `each input is at most ${MAX_EMBED_INPUT_CHARS} characters`))
      .min(1, "input needs at least 1 string")
      .max(64, "input takes at most 64 strings"),
  })
  .strict()
  .refine((b) => b.input.reduce((n, s) => n + s.length, 0) <= MAX_EMBED_TOTAL_CHARS, `input is at most ${MAX_EMBED_TOTAL_CHARS} characters in total`);

export interface EmbedRouteDeps {
  /** Job kinds config (LLM_KINDS_PATH); absent means 503. */
  kinds?: KindsConfig;
  /** HTTP client for the embeddings call; tests pass a fake. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export function makeEmbedRoute(deps: EmbedRouteDeps) {
  return async function embedHandler(req: Request, res: Response): Promise<void> {
    const parsed = embedRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_REQUEST",
        details: { issues: parsed.error.issues },
      });
      return;
    }
    if (!deps.kinds) {
      res.status(503).json({ error: "Job kinds are not configured on this engine. Set LLM_KINDS_PATH.", code: "KINDS_NOT_CONFIGURED" });
      return;
    }

    const abortController = new AbortController();
    const onClose = () => { if (!res.writableFinished) abortController.abort(); };
    res.once("close", onClose);
    try {
      const result = await runEmbed(parsed.data.kind, parsed.data.input, { kinds: deps.kinds, fetchImpl: deps.fetchImpl, signal: abortController.signal });
      if (abortController.signal.aborted) return;
      res.status(200).json(result);
    } catch (e: unknown) {
      if (abortController.signal.aborted) return;
      if (e instanceof KindError) {
        res.status(e.status).json({ error: e.message, code: e.code, ...(e.details ? { details: e.details } : {}) });
      } else {
        res.status(500).json({ error: e instanceof Error ? e.message : String(e), code: "INTERNAL_ERROR" });
      }
    }
  };
}
