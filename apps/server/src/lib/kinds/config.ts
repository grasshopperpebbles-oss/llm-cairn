import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

/** Fields every target type may carry: another kind to try when this target can't run the request, and a path it needs. */
const fallbackFields = {
  fallback: z.string().min(1).optional(),
  requiresPath: z.string().min(1).refine((p) => isAbsolute(p), "requiresPath must be an absolute path").optional(),
};

const openAICompatibleTarget = z.object({
  type: z.literal("openai-compatible"),
  baseUrl: z.string().min(1),
  model: z.string().min(1),
  apiKey: z.string().optional(),
  jsonMode: z.enum(["json_schema", "json_object", "prompt"]).optional(),
  reasoningEffort: z.enum(["off", "low", "medium", "high", "xhigh", "on"]).optional(),
  timeoutMs: z.number().int().positive(),
  maxConcurrency: z.number().int().positive().optional(),
  ...fallbackFields,
});

const cliTarget = z.object({
  type: z.literal("cli"),
  cli: z.enum(["claude", "cursor-agent", "codex"]),
  model: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive(),
  maxConcurrency: z.number().int().positive().default(2),
  ...fallbackFields,
});

// No grok: the orchestrator has no grok_only mode.
const providerTarget = z.object({
  type: z.literal("provider"),
  provider: z.enum(["anthropic", "gemini", "openai"]),
  model: z.string().min(1),
  timeoutMs: z.number().int().positive(),
  ...fallbackFields,
});

const kindTarget = z.discriminatedUnion("type", [openAICompatibleTarget, cliTarget, providerTarget]);

/** Extra kinds beyond light and heavy are named in lowercase-and-dashes, e.g. "summarize". */
export const KIND_NAME_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;

export const kindsConfigSchema = z
  .object({ light: kindTarget, heavy: kindTarget })
  .catchall(kindTarget)
  .superRefine((cfg, ctx) => {
    for (const key of Object.keys(cfg)) {
      if (!KIND_NAME_PATTERN.test(key)) {
        ctx.addIssue({ code: "custom", path: [key], message: `kind name "${key}" must match ${KIND_NAME_PATTERN}` });
      }
    }
    const fallbackOf = (k: string) => (Object.hasOwn(cfg, k) ? (cfg as Record<string, { fallback?: string }>)[k]!.fallback : undefined);
    for (const key of Object.keys(cfg)) {
      const fb = fallbackOf(key);
      if (fb === undefined) continue;
      const path = [key, "fallback"];
      if (fb === key) {
        ctx.addIssue({ code: "custom", path, message: `kind "${key}" cannot fall back to itself` });
      } else if (!Object.hasOwn(cfg, fb)) {
        ctx.addIssue({ code: "custom", path, message: `fallback "${fb}" is not a kind in this file` });
      } else {
        // Follow the chain from this kind; coming back to it is a cycle. A cycle that does not include this kind is
        // reported on its own members.
        const chain = [key];
        let next: string | undefined = fb;
        while (next !== undefined && Object.hasOwn(cfg, next) && !chain.includes(next)) {
          chain.push(next);
          next = fallbackOf(next);
        }
        if (next === key) ctx.addIssue({ code: "custom", path, message: `fallback chain ${[...chain, key].join(" -> ")} is a cycle` });
      }
    }
  });

export type Kind = string;
export type OpenAICompatibleTarget = z.infer<typeof openAICompatibleTarget>;
export type CliTarget = z.infer<typeof cliTarget>;
export type ProviderTarget = z.infer<typeof providerTarget>;
export type KindTarget = OpenAICompatibleTarget | CliTarget | ProviderTarget;
export type KindsConfig = { light: KindTarget; heavy: KindTarget } & Record<string, KindTarget>;

/** The kind's target, or undefined. Own keys only: a request-supplied name like "constructor" must not hit Object.prototype. */
export function getKindTarget(cfg: KindsConfig, name: string): KindTarget | undefined {
  return Object.hasOwn(cfg, name) ? cfg[name] : undefined;
}

/** Configured kind names, light and heavy first, then the rest in file order. */
export function kindNames(cfg: KindsConfig): string[] {
  return ["light", "heavy", ...Object.keys(cfg).filter((k) => k !== "light" && k !== "heavy")];
}

export function loadKindsConfig(path: string): KindsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = kindsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${path}: ${issue.path.join(".")}: ${issue.message}`);
  }
  return parsed.data;
}

function describeTarget(t: KindTarget): string {
  switch (t.type) {
    case "openai-compatible":
      return `openai-compatible ${t.model} @ ${t.baseUrl}`;
    case "cli":
      return `cli ${t.cli}`;
    case "provider":
      return `provider ${t.provider} ${t.model}`;
  }
}

export function describeKinds(cfg: KindsConfig): string {
  return kindNames(cfg)
    .map((k) => {
      const t = cfg[k]!;
      return `${k} -> ${describeTarget(t)}${t.fallback ? ` (fallback ${t.fallback})` : ""}${t.requiresPath ? ` (needs ${t.requiresPath})` : ""}`;
    })
    .join("; ");
}

/** The URL's host, or undefined when it does not parse. */
export function hostOf(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return undefined;
  }
}

function ipv4Octets(host: string): number[] | undefined {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return undefined;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : undefined;
}

/**
 * Local means this machine or the home network: loopback (127/8, ::1), `localhost`, `*.local` (mDNS), RFC1918
 * (10/8, 172.16/12, 192.168/16) and link-local (169.254/16, fe80::/10). Anything else may be a billed hosted API.
 */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  const o = ipv4Octets(h);
  if (o) {
    const [a, b] = o;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (h === "::1") return true;
  return /^fe[89ab][0-9a-f]?:/.test(h);
}

/**
 * Why an openai-compatible target counts as paid, or undefined when it is free. An apiKey means a server that
 * bills or meters; a host that is not local may be a hosted API (OpenRouter, Groq, api.openai.com). A URL that does
 * not parse counts as paid (fail closed). Never includes the key itself.
 */
export function openAICompatiblePaidReason(target: OpenAICompatibleTarget): string | undefined {
  if (target.apiKey) return "it has an apiKey";
  const host = hostOf(target.baseUrl);
  if (host === undefined) return `its baseUrl ${target.baseUrl} is not local (not a URL)`;
  if (!isLocalHost(host)) return `its host ${host} is not local`;
  return undefined;
}

/** Paid targets are refused when LLM_CAIRN_BLOCK_LIVE_API=1: every provider target, and openai-compatible ones per above. */
export function isPaidTarget(target: KindTarget): boolean {
  if (target.type === "provider") return true;
  if (target.type === "openai-compatible") return openAICompatiblePaidReason(target) !== undefined;
  return false;
}
