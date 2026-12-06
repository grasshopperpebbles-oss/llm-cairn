/**
 * The gateway's own settings, read in one place. Provider keys and the other unprefixed
 * settings (ANTHROPIC_API_KEY, OLLAMA_BASE_URL, LLM_KINDS_PATH, ...) are read where they are used.
 * Key values never appear in a log line or an error message.
 */

export interface ApiKey {
  name?: string;
  key: string;
}

export interface GatewayConfig {
  apiKeys: ApiKey[];
  blockLiveApi: boolean;
  self: boolean;
  selfTimeoutMs: number;
  /** Most CLI processes at once across every path; undefined means unlimited. */
  maxCli: number | undefined;
  /** How long a request waits for a CLI slot before the gateway answers ENGINE_BUSY. */
  cliWaitMs: number;
  defaultTimeoutMs: number;
  port: number;
  /** Address to listen on (LLM_CAIRN_HOST); undefined means all interfaces. */
  host: string | undefined;
  /** Another llm-cairn to pass /v1/* requests to while it is healthy (LLM_CAIRN_UPSTREAM_URL); undefined means off. */
  upstreamUrl: string | undefined;
  /** Extra Host names (lowercase, no port) the "self" key's Host check accepts (LLM_CAIRN_SELF_HOSTS); empty means none. */
  selfHosts: string[];
}

export class GatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayConfigError";
  }
}

const MIN_KEY_LENGTH = 32;
const NAME_PATTERN = /^[a-z0-9-]+$/;

/** Parses `[name:]key` entries separated by commas. Whitespace is trimmed and empty entries are skipped. */
export function parseApiKeys(raw: string | undefined): ApiKey[] {
  const keys: ApiKey[] = [];
  const seen = new Set<string>();
  const seenKeys = new Map<string, number>();
  const tokens = (raw ?? "").split(",").map((t) => t.trim()).filter((t) => t !== "");
  tokens.forEach((token, i) => {
    let entry: ApiKey = { key: token };
    const colon = token.indexOf(":");
    if (colon > 0 && NAME_PATTERN.test(token.slice(0, colon))) {
      entry = { name: token.slice(0, colon), key: token.slice(colon + 1) };
    }
    if (entry.key.length < MIN_KEY_LENGTH) {
      // Say which entry, never what it holds.
      const label = entry.name ? `entry ${i + 1} (${entry.name})` : `entry ${i + 1}`;
      throw new GatewayConfigError(`LLM_CAIRN_API_KEYS ${label}: every key must be at least ${MIN_KEY_LENGTH} characters.`);
    }
    const first = seenKeys.get(entry.key);
    if (first !== undefined) {
      // Identify by position, never by value.
      throw new GatewayConfigError(`LLM_CAIRN_API_KEYS entry ${i + 1} repeats the key in entry ${first}; each key must appear once.`);
    }
    seenKeys.set(entry.key, i + 1);
    if (entry.name !== undefined) {
      if (seen.has(entry.name)) throw new GatewayConfigError(`LLM_CAIRN_API_KEYS names "${entry.name}" more than once; each name must be unique.`);
      seen.add(entry.name);
    }
    keys.push(entry);
  });
  return keys;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

export function parseFlag(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(v)) return true;
  if (FALSE_VALUES.has(v)) return false;
  throw new GatewayConfigError(`${name} must be one of 1/true/yes/on or 0/false/no/off (got "${raw}").`);
}

function parseInteger(name: string, raw: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const t = raw.trim();
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new GatewayConfigError(`${name} must be a plain decimal integer from ${min} to ${max} (got "${raw}").`);
  }
  return n;
}

function parseUpstreamUrl(raw: string | undefined): string | undefined {
  const t = raw?.trim();
  if (!t) return undefined;
  let u: URL | undefined;
  try { u = new URL(t); } catch { u = undefined; }
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
    throw new GatewayConfigError(`LLM_CAIRN_UPSTREAM_URL must be an http:// or https:// URL.`);
  }
  // fetch refuses a URL with credentials, and a query or fragment would break "<url>/health". Never echo the value.
  if (u.username || u.password || u.search || u.hash || t.includes("?") || t.includes("#")) {
    throw new GatewayConfigError(`LLM_CAIRN_UPSTREAM_URL must not contain a user name, password, query or fragment.`);
  }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
}

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Comma-separated host names, no port or scheme. Lowercased; empty entries skipped. */
function parseSelfHosts(raw: string | undefined): string[] {
  const names = (raw ?? "").split(",").map((t) => t.trim().toLowerCase()).filter((t) => t !== "");
  for (const [i, name] of names.entries()) {
    if (!HOST_NAME.test(name)) {
      throw new GatewayConfigError(`LLM_CAIRN_SELF_HOSTS entry ${i + 1} must be a plain host name with no port or scheme (got "${name}").`);
    }
  }
  return names;
}

const LEGACY_PREFIX = "LLM_ENGINE_";
const LEGACY_REPLACEMENTS: Record<string, string> = {
  LLM_ENGINE_SERVICE_KEY: "LLM_CAIRN_API_KEYS",
  LLM_ENGINE_ALLOW_LIVE_API: "LLM_CAIRN_BLOCK_LIVE_API (opposite sense: 1 blocks)",
  LLM_ENGINE_ALLOW_SELF: "LLM_CAIRN_SELF",
};

/**
 * One WARNING line naming every legacy variable present in the environment (names only, never values), or
 * undefined when there are none. These variables are never read; the line says so and names the replacement.
 */
export function legacyEnvWarning(env: Record<string, string | undefined>): string | undefined {
  const names = Object.keys(env).filter((k) => k.startsWith(LEGACY_PREFIX) && env[k] !== undefined).sort();
  if (names.length === 0) return undefined;
  const parts = names.map((n) => `${n} (${LEGACY_REPLACEMENTS[n] ? `use ${LEGACY_REPLACEMENTS[n]}` : "no replacement"})`);
  return `[config] WARNING: ignoring legacy variables, which are no longer read: ${parts.join(", ")}.`;
}

export function loadGatewayConfig(env: Record<string, string | undefined>): GatewayConfig {
  const apiKeys = parseApiKeys(env.LLM_CAIRN_API_KEYS);
  if (apiKeys.length === 0) {
    throw new GatewayConfigError(
      env.LLM_ENGINE_SERVICE_KEY
        ? "LLM_ENGINE_SERVICE_KEY is no longer read. Set LLM_CAIRN_API_KEYS instead (comma-separated, each key at least 32 characters, optionally name:key)."
        : "LLM_CAIRN_API_KEYS must be set: comma-separated, each key at least 32 characters, optionally name:key."
    );
  }
  return {
    apiKeys,
    blockLiveApi: parseFlag("LLM_CAIRN_BLOCK_LIVE_API", env.LLM_CAIRN_BLOCK_LIVE_API, false),
    self: parseFlag("LLM_CAIRN_SELF", env.LLM_CAIRN_SELF, true),
    selfTimeoutMs: parseInteger("LLM_CAIRN_SELF_TIMEOUT_MS", env.LLM_CAIRN_SELF_TIMEOUT_MS, 60_000, 1),
    maxCli: parseInteger("LLM_CAIRN_MAX_CLI", env.LLM_CAIRN_MAX_CLI, 0, 0) || undefined,
    cliWaitMs: parseInteger("LLM_CAIRN_CLI_WAIT_MS", env.LLM_CAIRN_CLI_WAIT_MS, 60_000, 0),
    defaultTimeoutMs: parseInteger("DEFAULT_TIMEOUT_MS", env.DEFAULT_TIMEOUT_MS, 30_000, 1),
    port: parseInteger("PORT", env.PORT, 3000, 1, 65535),
    host: env.LLM_CAIRN_HOST?.trim() || undefined,
    upstreamUrl: parseUpstreamUrl(env.LLM_CAIRN_UPSTREAM_URL),
    selfHosts: parseSelfHosts(env.LLM_CAIRN_SELF_HOSTS),
  };
}
