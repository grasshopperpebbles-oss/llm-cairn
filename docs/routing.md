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
