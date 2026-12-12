# Routing and modes

`/v1/complete`, `/v1/stream` and `/v1/research` take a `mode`. A request sends either a `mode` or a `kind` (see [kinds.md](kinds.md)), not both.

| Mode | What runs |
|---|---|
| `auto` (default) | Gemini first; on error, Anthropic. Needs at least one of the two configured. |
| `claude_only` | Anthropic only. |
| `gemini_only` | Gemini only. |
| `openai_only` | OpenAI only. |
| `router` | The router picks a model from the registry by `task` and `policy`, and fails over down the chain. |
| `mock` | The mock provider. No network, no key. |

A mode whose provider is not configured returns 503 `PROVIDER_NOT_CONFIGURED`.

## Router mode

The router builds a chain of candidate models and tries them in order. Only configured providers are candidates (Ollama is always a candidate; a call to it fails over if no daemon answers). It retries on the next candidate after overload, rate limit, unreachable or timeout errors.

`task` filters candidates:

| Task | Requires |
|---|---|
| `coding` | code capability |
| `architecture` | code and long context, quality `strong` or better |
| `security_review` | code capability, quality `frontier` |
| `documentation`, `summarization`, `general` | any model |

`policy` orders them:

| Policy | Prefers |
|---|---|
| `cost` | cheapest, then best quality |
| `latency` | fastest, then best quality |
| `quality` | best quality, then cheapest |
| `local_first` | local models (the configured OpenAI-compatible endpoint first), then best quality |
| `balanced` | best quality, then cheapest, then fastest |

The response of a router request includes `routing`: the task, the policy, the model selected, the chain considered, and any failed attempts. Send `model` to promote that model id to the front of the chain; it is ignored if the model is not already a candidate for the task and policy.

```sh
curl http://localhost:3000/v1/complete \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"mode":"router","task":"coding","policy":"cost","user":"Write a function that reverses a string."}'
```

## The registry

The router chooses from a built-in registry of models with coarse tiers (cost, latency, quality), capabilities and location (cloud or local). Replace it by setting `LLM_REGISTRY_PATH` to a JSON array of entries. Each entry has `id`, `provider`, `modelId`, `location`, `tiers`, `capabilities`, `supportsWebSearch`, `source` and `sourcedAt`. The built-in list in `packages/llm-cairn/src/router/registry.ts` is the reference for the shape. Tiers drive routing; they are rough, so adjust them to your own judgment of your models.

## Structured output

Send `jsonSchema` and the gateway asks the provider for JSON that matches it and validates the result. A response that does not validate returns 422 `JSON_VALIDATION_FAILED`.

## Errors

Errors are JSON: `{"error": "...", "code": "..."}`. Common codes and statuses: `UNAUTHORIZED` 401, `INVALID_REQUEST` 400, `LIVE_API_BLOCKED` 403, `PROVIDER_NOT_CONFIGURED` 503, `PROVIDER_ERROR` and `ALL_PROVIDERS_FAILED` 502, `JSON_VALIDATION_FAILED` 422, `TIMEOUT` 504, `UPSTREAM_RATE_LIMITED` 429, `UPSTREAM_OVERLOADED` and `UPSTREAM_UNREACHABLE` 503.

## Streaming

`/v1/stream` takes the same body and returns `text/event-stream`. Only providers that implement streaming can serve it: `openai`, `openai-compatible` and `mock`. Images are not supported when streaming.

## Upstream with local fallback

Set `LLM_CAIRN_UPSTREAM_URL` to another llm-cairn and this gateway becomes a front for it. Each `/v1/*` request is first checked by service auth here, then:

- When the upstream is healthy, the request goes to it: the method, path and query, `Authorization` (or `X-Service-Key`), `Content-Type` and the JSON body. Its status, `Content-Type` and body come back unchanged and stream as they arrive, so `/v1/stream` answers stay SSE. Any status the upstream sends is final, including `503 ENGINE_BUSY` and `503 ENGINE_ACCOUNT_UNAVAILABLE`; it is never retried here. A caller that disconnects cancels the upstream request.
- When it is not, this gateway serves the request itself, exactly as it would without the setting.

Healthy means `GET <url>/health` answered `200` with `"ok": true` and `"service": "llm-cairn"` within 2 seconds. The result is kept for 10 seconds. A request that cannot reach the upstream at all (connection refused, reset or dropped before any answer, or the name does not resolve) is served here and the upstream counts as down for the next 10 seconds. Any other failure before the upstream answers is not served here, because the request may still be running upstream: the caller gets `502` with code `UPSTREAM_ERROR`.

The forward sets no time limit of its own on the upstream's answer; the upstream's own timeouts end a request. Each forwarded request carries `X-LLM-Cairn-Forwarded: 1`, and a request that arrives with that header is always served where it arrives, so an upstream URL that points back at the same gateway (or a chain of them) cannot loop.

The caller's key is passed on as is, so it must be valid on the upstream too. The `self` key is accepted only from loopback, so it works upstream only when the upstream URL is itself a loopback address (for example a tunnel to it). The forward sends the upstream's own host as `Host`, so `LLM_CAIRN_SELF_HOSTS` is not needed on the upstream for that.

A forwarded `kind` request runs with the upstream's kinds file, including its `fallback` chains, not this gateway's. This gateway's kinds and fallbacks apply only when it serves the request itself. See [kinds.md](kinds.md#fallback).

At startup the gateway prints `[config] Upstream: <url> (local fallback)`.
