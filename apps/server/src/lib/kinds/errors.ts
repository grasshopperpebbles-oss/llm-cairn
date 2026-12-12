import type { Kind } from "./config.js";

/**
 * A kind request failure: names the kind and the target. Only TARGET_UNREACHABLE, TARGET_MODEL_UNAVAILABLE and
 * TARGET_UNAVAILABLE (the request never ran) are retried, and only on the kind the target names as its fallback.
 */
export class KindError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: Record<string, unknown>) {
    super(message);
    this.name = "KindError";
  }
}

const Cap = (kind: Kind) => kind.charAt(0).toUpperCase() + kind.slice(1);
const Jobs = (kind: Kind) => `${Cap(kind)} jobs`;
const Job = (kind: Kind) => `${Cap(kind)} job`;

/** The kind is well-formed but the kinds file has no entry for it. */
export const kindNotConfigured = (kind: Kind) =>
  new KindError(503, "KINDS_NOT_CONFIGURED", `Job kind "${kind}" is not configured on this engine. Add it to the kinds file (LLM_KINDS_PATH).`);

/** `where` is the target as a phrase, e.g. "local-model at http://host:1234/v1" or "the claude CLI". */
export const unreachable = (kind: Kind, where: string, hint?: string) =>
  new KindError(502, "TARGET_UNREACHABLE", `${Jobs(kind)} go to ${where}, which did not answer.${hint ? ` ${hint}` : ""}`);

export const modelUnavailable = (kind: Kind, model: string, where: string) =>
  new KindError(502, "TARGET_MODEL_UNAVAILABLE", `${Jobs(kind)} go to ${where}, which answered but has no model ${model}.`);

/** The target's requiresPath is missing (e.g. a model folder on a drive that is not attached). The target is never called. */
export const targetUnavailable = (kind: Kind, where: string, path: string) =>
  new KindError(503, "TARGET_UNAVAILABLE", `${Jobs(kind)} go to ${where}, which needs ${path}; it isn't there.`);

export const cliNotFound = (kind: Kind, cli: string) =>
  new KindError(502, "TARGET_UNREACHABLE", `${Jobs(kind)} go to the ${cli} CLI, which is not installed or not on PATH.`);

export const timedOut = (kind: Kind, seconds: number, where: string) =>
  new KindError(504, "TARGET_TIMEOUT", `${Job(kind)} timed out after ${seconds} s on ${where}.`);

export const providerError = (kind: Kind, where: string, detail: string) =>
  new KindError(502, "PROVIDER_ERROR", `${Job(kind)} failed on ${where}: ${detail.trim().slice(0, 500)}`);

export const badJson = (kind: Kind, where: string) =>
  new KindError(502, "BAD_JSON", `${Job(kind)} on ${where} did not return valid JSON.`);

export const imagesUnsupported = (kind: Kind, where: string) =>
  new KindError(400, "IMAGES_UNSUPPORTED", `${Jobs(kind)} go to ${where}, which does not accept images.`);

export const streamUnsupported = (kind: Kind, where: string) =>
  new KindError(422, "STREAM_UNSUPPORTED", `${Jobs(kind)} go to ${where}, which does not stream. Use POST /v1/complete.`);

export const selfOnly = (kind: Kind, cli: string) =>
  new KindError(403, "SELF_ONLY_TARGET", `${Jobs(kind)} go to the ${cli} CLI, which only the self key may use.`);

export const promptTooLarge = (kind: Kind, cli: string, limit: number) =>
  new KindError(400, "PROMPT_TOO_LARGE_FOR_TARGET", `${Job(kind)} prompt is too large for the ${cli} CLI, which takes it as an argument (limit ${limit} characters).`);
