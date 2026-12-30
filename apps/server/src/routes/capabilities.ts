import type { Request, Response } from "express";
import { spawn } from "node:child_process";
import type { KeyBundle } from "../lib/buildOrchestrator.js";
import { kindNames, type Kind, type KindsConfig, type KindTarget } from "../lib/kinds/config.js";
import { CLI_ADAPTERS } from "../lib/cli/registry.js";
import { cliChildEnv } from "../lib/cli/adapter.js";
import { pathExists } from "../lib/kinds/runKind.js";

/**
 * One job kind as reported to callers. Never carries the target's apiKey.
 * `reachable` is null for provider targets: they are paid APIs and capabilities
 * never calls one, so there is nothing honest to report. A kind whose requiresPath
 * is missing is false for every target type, with a `reason`.
 */
export interface KindInfo {
  type: KindTarget["type"];
  model?: string;
  cli?: string;
  where: string;
  supportsImages: boolean;
  reachable: boolean | null;
  /** Why the kind is not reachable, when the route knows without probing (a missing requiresPath). */
  reason?: string;
  /** The kind tried when this one's target can't run the request. */
  fallback?: Kind;
  checkedAt: string;
}

const KIND_REACHABILITY_TTL_MS = 10_000;
const KIND_PROBE_TIMEOUT_MS = 3_000;

/** Default CLI probe: `<command> --version` must exit 0 within 3 s. */
export function defaultProbeCli(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    // Same allowlisted env as a real run: the probe never hands a CLI the engine's keys.
    const child = spawn(command, ["--version"], { stdio: "ignore", env: cliChildEnv() });
    const timer = setTimeout(() => {
      child.kill();
      done(false);
    }, KIND_PROBE_TIMEOUT_MS);
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0));
  });
}

export interface CapabilityFact {
  id: string;
  value: "supported" | "unsupported" | "unknown";
  sourceKind: "configuration" | "static-registry" | "runtime-probe" | "declaration";
  source: string;
  observedAt: string;
  summary: string;
}

export interface CapabilitiesRouteDeps {
  envKeys: KeyBundle;
  ollamaBaseUrl?: string;
  /**
   * The OpenAI-compatible endpoint, when one is configured. Present here for the
   * same reason it is present in the orchestrator: it is a local runtime, and
   * `local-runtime` is named for the capability rather than for Ollama.
   */
  openaiCompatibleBaseUrl?: string;
  /**
   * Providers that actually implement `stream()`, from
   * `Orchestrator.streamingProviders()`. Passed in rather than re-derived here so the
   * `streaming` fact reports the objects the gateway really has. Derived rather
   * than declared, so a provider that gains streaming is reported with no edit here.
   */
  streamingProviders?: string[];
  fetchImplementation?: typeof fetch;
  /** The job kinds file, when configured. Omitted from the response when absent. */
  kinds?: KindsConfig;
  /** Is this CLI runnable? Default spawns `<command> --version` with a 3 s limit. */
  probeCli?: (command: string) => Promise<boolean>;
}

interface LocalRuntimeCandidate {
  label: string;
  base: string;
  probePath: string;
}

/**
 * Which local runtimes to ask, in order.
 *
 * `local-runtime` means "a configured local runtime is reachable". Any configured
 * local endpoint answering makes it `supported`, and
 * `source` names which one answered, so the dimension reports the capability
 * without collapsing which runtime provided it.
 *
 * A configured compatible endpoint is asked first because the operator named it
 * explicitly; Ollama is always a candidate because it needs no configuration to be
 * running on its default port.
 */
/**
 * `streaming` reports which configured providers can stream, derived from
 * `Orchestrator.streamingProviders()`.
 *
 * Providers that implement stream(), from Orchestrator.streamingProviders(). Derived
 * rather than declared, so a provider that gains streaming is reported with no edit
 * here.
 */
function streamingFact(deps: CapabilitiesRouteDeps): CapabilityFact {
  const providers = deps.streamingProviders ?? [];
  if (providers.length === 0) {
    return fact(
      "streaming",
      "unsupported",
      "configuration",
      "configured providers",
      "No configured provider implements streaming, so POST /v1/stream has nothing to stream from."
    );
  }
  return fact(
    "streaming",
    "supported",
    "configuration",
    "configured providers",
    `Streaming is available on POST /v1/stream from: ${[...providers].sort().join(", ")}. Providers absent from this list are configured but do not implement streaming yet.`
  );
}

function localRuntimeCandidates(deps: CapabilitiesRouteDeps): LocalRuntimeCandidate[] {
  const candidates: LocalRuntimeCandidate[] = [];
  const compatible = deps.openaiCompatibleBaseUrl || process.env.OPENAI_COMPATIBLE_BASE_URL || undefined;
  if (compatible) {
    // Reachability check is GET /models. LM Studio and Ollama both serve it
    // without a request body. Not every compatible server does, and some need auth.
    candidates.push({ label: "OpenAI-compatible endpoint", base: compatible.replace(/\/$/, ""), probePath: "/models" });
  }
  const ollama = deps.ollamaBaseUrl || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
  candidates.push({ label: "Ollama", base: ollama.replace(/\/$/, ""), probePath: "/api/tags" });
  return candidates;
}

function fact(
  id: string,
  value: CapabilityFact["value"],
  sourceKind: CapabilityFact["sourceKind"],
  source: string,
  summary: string
): CapabilityFact {
  return { id, value, sourceKind, source, observedAt: new Date().toISOString(), summary };
}

export function makeCapabilitiesRoute(deps: CapabilitiesRouteDeps) {
  const fetchImpl = deps.fetchImplementation ?? globalThis.fetch;
  const probeCli = deps.probeCli ?? defaultProbeCli;
  const kindCache = new Map<Kind, { at: number; probe: Promise<{ reachable: boolean | null; checkedAt: string }> }>();

  /** What the kind is and where it goes, without asking the target. */
  function describeKind(target: KindTarget, checkedAt: string): Omit<KindInfo, "reachable"> {
    switch (target.type) {
      case "openai-compatible":
        return { type: target.type, model: target.model, where: `${target.model} at ${target.baseUrl}`, supportsImages: true, checkedAt };
      case "cli":
        return {
          type: target.type,
          cli: target.cli,
          ...(target.model ? { model: target.model } : {}),
          where: target.path ? `the ${target.cli} CLI at ${target.path}` : `the ${target.cli} CLI`,
          supportsImages: CLI_ADAPTERS[target.cli].supportsImages,
          checkedAt,
        };
      case "provider":
        return { type: target.type, model: target.model, where: `${target.provider} ${target.model}`, supportsImages: target.provider === "anthropic", checkedAt };
    }
  }

  /** Asks the target whether it answers. Provider targets are paid APIs and are never asked: null. */
  async function probeReachable(target: KindTarget): Promise<boolean | null> {
    switch (target.type) {
      case "openai-compatible": {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), KIND_PROBE_TIMEOUT_MS);
        try {
          const response = await fetchImpl(`${target.baseUrl.replace(/\/$/, "")}/models`, {
            signal: controller.signal,
            // A server with auth on answers /models only with the key completions would use.
            ...(target.apiKey ? { headers: { authorization: `Bearer ${target.apiKey}` } } : {}),
          });
          return response.ok;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      }
      case "cli":
        try {
          return await probeCli(target.path ?? CLI_ADAPTERS[target.cli].command);
        } catch {
          return false;
        }
      case "provider":
        return null;
    }
  }

  /**
   * The kind's report. A missing requiresPath is checked on every call, outside the cache, so it agrees with the
   * per-request check; the target's reachability is cached per kind for 10 s so polling /v1/capabilities cannot
   * hammer a target.
   */
  async function kindInfo(kind: Kind, target: KindTarget): Promise<KindInfo> {
    const fallback = target.fallback ? { fallback: target.fallback } : {};
    // A missing requiresPath means the target is never called, so it is not reachable whatever a probe would say.
    if (target.requiresPath && !(await pathExists(target.requiresPath))) {
      return { ...describeKind(target, new Date().toISOString()), ...fallback, reachable: false, reason: `needs ${target.requiresPath}; it isn't there.` };
    }
    let hit = kindCache.get(kind);
    if (!hit || Date.now() - hit.at >= KIND_REACHABILITY_TTL_MS) {
      const checkedAt = new Date().toISOString();
      hit = { at: Date.now(), probe: probeReachable(target).then((reachable) => ({ reachable, checkedAt })) };
      kindCache.set(kind, hit);
    }
    const { reachable, checkedAt } = await hit.probe;
    return { ...describeKind(target, checkedAt), ...fallback, reachable };
  }

  return async function capabilitiesHandler(req: Request, res: Response): Promise<void> {
    const observedAt = new Date().toISOString();
    const hostedConfigured = Boolean(
      deps.envKeys.anthropic || deps.envKeys.gemini || deps.envKeys.openai || deps.envKeys.grok
    );

    const candidates = localRuntimeCandidates(deps);
    let localRuntime: CapabilityFact = fact(
      "local-runtime",
      "unknown",
      "runtime-probe",
      candidates.map((candidate) => candidate.base).join(", "),
      "Local runtime probe was not performed."
    );

    if (typeof fetchImpl === "function") {
      const tried: string[] = [];
      for (const candidate of candidates) {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 1500);
          try {
            const response = await fetchImpl(`${candidate.base}${candidate.probePath}`, {
              signal: controller.signal,
            });
            if (response.ok) {
              localRuntime = fact(
                "local-runtime",
                "supported",
                "runtime-probe",
                candidate.base,
                `${candidate.label} answered ${candidate.probePath}.`
              );
              break;
            }
            tried.push(`${candidate.label} returned HTTP ${response.status}`);
          } finally {
            clearTimeout(timeout);
          }
        } catch {
          tried.push(`${candidate.label} was unreachable`);
        }
      }
      if (localRuntime.value !== "supported") {
        localRuntime = fact(
          "local-runtime",
          "unsupported",
          "runtime-probe",
          candidates.map((candidate) => candidate.base).join(", "),
          `No local runtime answered within the probe window: ${tried.join("; ")}.`
        );
      }
    }

    const embedKinds = deps.kinds ? kindNames(deps.kinds).filter((k) => deps.kinds![k]!.type === "openai-compatible") : [];
    const capabilities: CapabilityFact[] = [
      fact(
        "completion",
        "supported",
        "declaration",
        "POST /v1/complete",
        "Non-streaming completion is available."
      ),
      fact(
        "structured-output",
        "supported",
        "declaration",
        "POST /v1/research",
        "Structured research/completion paths are available."
      ),
      fact(
        "mock-completion",
        "supported",
        "declaration",
        "mode:mock",
        "Deterministic mock completion is available without providers."
      ),
      localRuntime,
      fact(
        "hosted-providers",
        hostedConfigured ? "supported" : "unsupported",
        "configuration",
        "env provider keys",
        hostedConfigured
          ? "At least one cloud provider key is configured."
          : "No cloud provider keys are configured."
      ),
      fact(
        "agent-runs",
        "unsupported",
        "declaration",
        "not implemented",
        "Agent-run API is not implemented in this gateway."
      ),
      fact(
        "intent-routing",
        "supported",
        "declaration",
        "mode:router",
        "Per-request intent routing is available on POST /v1/complete and POST /v1/research via mode:router with task/policy (experimental). Model availability is reported separately by hosted-providers and local-runtime."
      ),
      streamingFact(deps),
      fact(
        "embeddings",
        embedKinds.length ? "supported" : "unsupported",
        "configuration",
        "POST /v1/embed",
        embedKinds.length
          ? `Embeddings are available on POST /v1/embed for kinds on an openai-compatible target: ${embedKinds.join(", ")}.`
          : "No kind in the kinds file has an openai-compatible target, so POST /v1/embed has nothing to call."
      ),
    ];

    const filterId = typeof req.params.id === "string" ? req.params.id : undefined;
    if (filterId) {
      const match = capabilities.find((c) => c.id === filterId);
      if (!match) {
        res.status(404).json({ error: `Unknown capability ${filterId}.`, code: "NOT_FOUND" });
        return;
      }
      const status = match.value === "supported" ? 200 : match.value === "unsupported" ? 503 : 200;
      res.status(status).json({ ok: match.value === "supported", capability: match, observedAt });
      return;
    }

    const body: { ok: true; capabilities: CapabilityFact[]; observedAt: string; kinds?: Record<Kind, KindInfo> } = {
      ok: true,
      capabilities,
      observedAt,
    };
    if (deps.kinds) {
      const names = kindNames(deps.kinds);
      const infos = await Promise.all(names.map((name) => kindInfo(name, deps.kinds![name]!)));
      body.kinds = Object.fromEntries(names.map((name, i) => [name, infos[i]!]));
    }
    res.status(200).json(body);
  };
}
