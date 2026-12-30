import express from "express";
import cors from "cors";
import { readFileSync } from "node:fs";

import { loadRegistry, type ModelRegistry } from "@grasshopperpebbles/llm-cairn";
import { makeCompleteRoute } from "./routes/complete.js";
import { makeStreamRoute } from "./routes/stream.js";
import { makeEmbedRoute } from "./routes/embed.js";
import { makeResearchRoute } from "./routes/research.js";
import { makeHealthRoute } from "./routes/health.js";
import { makeReadyRoute } from "./routes/ready.js";
import { makeCapabilitiesRoute } from "./routes/capabilities.js";
import { buildOrchestrator } from "./lib/buildOrchestrator.js";
import { loadKindsConfig, describeKinds, type KindsConfig } from "./lib/kinds/config.js";
import { makeServiceAuth } from "./middleware/serviceAuth.js";
import { makeRequestLog } from "./middleware/requestLog.js";
import { makeLiveApiGuard } from "./middleware/liveApiGuard.js";
import { makeCliSlots } from "./lib/cli/cliSlots.js";
import { makeUpstreamProbe } from "./lib/upstream.js";
import { makeUpstreamForward } from "./middleware/upstream.js";
import { loadGatewayConfig, legacyEnvWarning, GatewayConfigError, type GatewayConfig } from "./config.js";
import { kindsLiveLines, selfStartupLine, selfHostsStartupLine, liveApiStartupLine, envCompatiblePaidReason } from "./lib/startupLog.js";

const requestLog = makeRequestLog();
const app = express();
app.use(cors());
app.use(express.json({ limit: "8mb" }));

let config: GatewayConfig;
try {
  config = loadGatewayConfig(process.env);
} catch (e) {
  if (!(e instanceof GatewayConfigError)) throw e;
  console.error(`[fatal] ${e.message}`);
  process.exit(1);
}
const legacyWarning = legacyEnvWarning(process.env);
if (legacyWarning) console.warn(legacyWarning);
const keyNames = config.apiKeys.map((k) => k.name).filter(Boolean);
console.info(`[config] API keys: ${config.apiKeys.length} (${keyNames.length ? keyNames.join(", ") : "unnamed"})`);
const DEFAULT_TIMEOUT_MS = config.defaultTimeoutMs;
const envKeys = {
  anthropic: process.env.ANTHROPIC_API_KEY || undefined,
  gemini: process.env.GOOGLE_API_KEY || undefined,
  openai: process.env.OPENAI_API_KEY || undefined,
  grok: process.env.XAI_API_KEY || undefined,
};

const openaiCompatible = {
  baseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL || undefined,
  model: process.env.OPENAI_COMPATIBLE_MODEL || undefined,
  apiKey: process.env.OPENAI_COMPATIBLE_API_KEY || undefined,
  jsonMode: (process.env.OPENAI_COMPATIBLE_JSON_MODE || undefined) as "json_schema" | "json_object" | "prompt" | undefined,
};

console.info(
  `[config] Available providers: ${[
    "mock",
    envKeys.anthropic && "anthropic",
    envKeys.gemini && "gemini",
    envKeys.openai && "openai",
    envKeys.grok && "grok",
    openaiCompatible.baseUrl && openaiCompatible.model && "openai-compatible",
    "ollama",
  ]
    .filter(Boolean)
    .join(", ")}.`
);

let registry: ModelRegistry | undefined;
const registryPath = process.env.LLM_REGISTRY_PATH;
if (registryPath) {
  try {
    registry = loadRegistry(JSON.parse(readFileSync(registryPath, "utf8")));
  } catch (e) {
    console.error(
      `[fatal] LLM_REGISTRY_PATH could not be loaded: ${e instanceof Error ? e.message : String(e)}`
    );
    process.exit(1);
  }
}

let kinds: KindsConfig | undefined;
const kindsPath = process.env.LLM_KINDS_PATH;
if (kindsPath) {
  try {
    kinds = loadKindsConfig(kindsPath);
    console.info(`[config] Kinds: ${describeKinds(kinds)}`);
  } catch (e) {
    console.error(`[fatal] LLM_KINDS_PATH could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
} else {
  console.info("[config] Kinds: not configured (LLM_KINDS_PATH unset).");
}

if (config.self) {
  console.info(selfStartupLine(Boolean(kinds)));
  const hostsLine = selfHostsStartupLine(config.selfHosts);
  if (hostsLine) console.info(hostsLine);
}

// Paid provider APIs are allowed unless LLM_CAIRN_BLOCK_LIVE_API=1. With the guard on, the self key, mock mode, and a
// router request with no cloud key still work. A cloud key makes router failover billable.
const ALLOW_LIVE_API = !config.blockLiveApi;
const cloudKeysConfigured = Boolean(envKeys.anthropic || envKeys.gemini || envKeys.openai || envKeys.grok);
// The router prefers an OPENAI_COMPATIBLE_* endpoint as its local model, so a paid one (apiKey or non-local host) is
// as billable as a cloud key and blocks router the same way.
const paidCompatibleReason = envCompatiblePaidReason(openaiCompatible);
console.info(liveApiStartupLine(ALLOW_LIVE_API, cloudKeysConfigured, paidCompatibleReason));
const liveApiGuard = makeLiveApiGuard(ALLOW_LIVE_API, { cloudKeysConfigured, paidCompatibleReason });
// /v1/complete runs kinds, so its guard judges a kind request by the target the kinds file maps it to.
const completeLiveApiGuard = makeLiveApiGuard(ALLOW_LIVE_API, { cloudKeysConfigured, paidCompatibleReason, kinds, judgeKinds: true });
if (kinds) {
  for (const { level, line } of kindsLiveLines(kinds, ALLOW_LIVE_API)) (level === "warn" ? console.warn : console.info)(line);
}

console.info(`[config] CLI processes: ${config.maxCli === undefined ? "unlimited" : `at most ${config.maxCli}`}, wait ${config.cliWaitMs} ms for a slot.`);
const cliSlots = makeCliSlots(config.maxCli, config.cliWaitMs);

// With LLM_CAIRN_UPSTREAM_URL set, /v1/* requests go to that gateway while it is healthy and are served here when
// it is not. The forward runs after service auth (and the request log), before the live-API guard and the routes.
const upstreamForward: express.RequestHandler[] = [];
if (config.upstreamUrl) {
  console.info(`[config] Upstream: ${config.upstreamUrl} (local fallback)`);
  upstreamForward.push(makeUpstreamForward({ url: config.upstreamUrl, probe: makeUpstreamProbe(config.upstreamUrl) }));
}

const selfAuthOptions = { allowSelf: config.self, selfHosts: config.selfHosts };

// blockPaid: the guard judges the requested kind; the routes keep a kind from falling back to a paid target.
const routeDeps = { envKeys, defaultTimeoutMs: DEFAULT_TIMEOUT_MS, registry, openaiCompatible, kinds, selfTimeoutMs: config.selfTimeoutMs, cliSlots, blockPaid: !ALLOW_LIVE_API };

app.use("/v1/complete", makeServiceAuth(config.apiKeys, selfAuthOptions), requestLog, ...upstreamForward, completeLiveApiGuard);
app.post("/v1/complete", makeCompleteRoute(routeDeps));

// Kind requests on /v1/stream are judged by the same target rules as /v1/complete.
app.use("/v1/stream", makeServiceAuth(config.apiKeys, selfAuthOptions), requestLog, ...upstreamForward, completeLiveApiGuard);
app.post("/v1/stream", makeStreamRoute(routeDeps));

// Embeddings run on a kind's openai-compatible target, so the kind rules (and the live-API guard on it) apply as on /v1/complete.
app.use("/v1/embed", makeServiceAuth(config.apiKeys, selfAuthOptions), requestLog, ...upstreamForward, completeLiveApiGuard);
app.post("/v1/embed", makeEmbedRoute(routeDeps));

app.use("/v1/research", makeServiceAuth(config.apiKeys), requestLog, ...upstreamForward, liveApiGuard);
app.post("/v1/research", makeResearchRoute(routeDeps));

app.use("/v1/capabilities", makeServiceAuth(config.apiKeys, selfAuthOptions), requestLog, ...upstreamForward);
// Which providers can stream is a property of the objects the gateway constructs, so
// ask them once at startup; a provider that gains stream() appears in
// /v1/capabilities with no edit here.
const streamingProviders = buildOrchestrator({
  envKeys,
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  registry,
  openaiCompatible,
}).streamingProviders();
console.log(`[config] Streaming providers: ${streamingProviders.length ? streamingProviders.join(", ") : "none"}.`);

const capabilitiesDeps = {
  envKeys,
  openaiCompatibleBaseUrl: openaiCompatible.baseUrl,
  streamingProviders,
  kinds,
};
app.get("/v1/capabilities", makeCapabilitiesRoute(capabilitiesDeps));
app.get("/v1/capabilities/:id", makeCapabilitiesRoute(capabilitiesDeps));

app.use("/health/ready", makeServiceAuth(config.apiKeys), requestLog);
app.get("/health/ready", makeReadyRoute(routeDeps));

const liveHandler = makeHealthRoute();
app.get("/health", liveHandler);
app.get("/health/live", liveHandler);

const port = config.port;
const host = config.host;
const onListen = () => console.log(`API listening on http://${host ?? "localhost"}:${port}`);
if (host) app.listen(port, host, onListen);
else app.listen(port, onListen);
