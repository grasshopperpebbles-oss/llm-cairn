# Job kinds

A kind is a name your callers use for a type of job, such as `light` or `heavy`. The kinds file maps each name to the target that runs it. Callers send `{"kind":"light","user":"..."}`; you change the target without touching callers.

Set `LLM_KINDS_PATH` to the file. Without it, a request with a `kind` gets 503 `KINDS_NOT_CONFIGURED`. A kind request cannot also send `mode`, `model`, `task`, `policy` or `keys`.

## File format

The file is a JSON object. `light` and `heavy` are required; add any other kinds with lowercase names (letters, digits, dashes, 2 to 41 characters). See [examples/kinds.example.json](../examples/kinds.example.json):

```json
{
  "light": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "your-local-model",
    "jsonMode": "json_schema",
    "timeoutMs": 60000
  },
  "heavy": {
    "type": "provider",
    "provider": "anthropic",
    "model": "claude-sonnet-5-5",
    "timeoutMs": 120000
  },
  "dev-claude": {
    "type": "cli",
    "cli": "claude",
    "timeoutMs": 240000,
    "maxConcurrency": 2
  }
}
```

## Target types

| `type` | Fields | Notes |
|---|---|---|
| `provider` | `provider` (`anthropic`, `gemini`, `openai`), `model`, `timeoutMs` | A paid API. Needs that provider's key. |
| `openai-compatible` | `baseUrl`, `model`, `timeoutMs`; optional `apiKey`, `jsonMode`, `reasoningEffort`, `maxConcurrency` | LM Studio, vLLM and similar. Counts as paid if it has an `apiKey` or a host that is not on this machine or a private network. |
| `cli` | `cli` (`claude`, `cursor-agent`, `codex`), `timeoutMs`; optional `model`, `path`, `maxConcurrency` (default 2) | Runs a local CLI. Only the `self` key may use it; see [self-mode.md](self-mode.md). Not available in the Docker image. |

Every target type also takes two optional fields:

- `fallback`: the name of another kind in the same file, tried when this target can't run the request. See [Fallback](#fallback).
- `requiresPath`: an absolute path that must exist for this target to be used, such as a model folder on a removable drive. It is checked on every request. When it is missing the target is not called and the kind fails with 503 `TARGET_UNAVAILABLE` (or falls back). A relative path stops startup with an error.

A kind's response has the usual fields plus `kind`, and `providerUsed` and `model` name what answered. `/v1/capabilities` lists each configured kind and whether its target is reachable (not checked for paid provider targets, which would cost money to probe).

## Embeddings

`POST /v1/embed` turns text into vectors using a kind whose target is `openai-compatible` (LM Studio, vLLM, Ollama's `/v1`, and similar), so point the kind at an embedding model:

```json
"embed": {
  "type": "openai-compatible",
  "baseUrl": "http://127.0.0.1:1234/v1",
  "model": "text-embedding-nomic-embed-text-v1.5",
  "timeoutMs": 30000,
  "maxConcurrency": 2
}
```

Request: `{ "kind": "embed", "input": ["first text", "second text"] }`. `input` has 1 to 64 strings, each non-empty and at most 32,000 characters, 256,000 in all. Response:

```json
{ "model": "text-embedding-nomic-embed-text-v1.5", "dimensions": 768, "vectors": [[0.01, "..."], [0.02, "..."]] }
```

`vectors[i]` is the embedding of `input[i]`. The gateway sends `{ "model", "input" }` to `{baseUrl}/embeddings` and reads `data[].embedding` (by `index`). `model` is what the server reports, else the target's `model`.

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_REQUEST` | Bad body: empty or oversized `input`, empty string, bad `kind` name. |
| 400 | `KIND_CANNOT_EMBED` | The kind's target is `cli` or `provider`. |
| 401 / 403 | | Missing or wrong key; `LIVE_API_BLOCKED` for a paid target while `LLM_CAIRN_BLOCK_LIVE_API=1`. |
| 502 | `PROVIDER_ERROR`, `TARGET_UNREACHABLE`, `TARGET_MODEL_UNAVAILABLE` | The server failed, did not answer, has no such model, or sent a malformed answer. |
| 503 | `KINDS_NOT_CONFIGURED` | No kinds file, or the kind is not in it. |
| 504 | `TARGET_TIMEOUT` | No answer within the target's `timeoutMs`. |

The target's `timeoutMs`, `maxConcurrency` and `requiresPath` apply. `fallback` is ignored: vectors from different models are not comparable.

## Fallback

A kind whose target can't run the request is retried on the kind its `fallback` names. That kind runs the same request with its own checks, and its own `fallback` applies in turn, so a chain (`a` to `b` to `c`) works. The file is refused at startup if a `fallback` names a kind that doesn't exist, names the kind itself, or forms a cycle.

A kind falls back only when the request never ran on its target:

- `TARGET_UNREACHABLE`: the connection to the server could not be made (refused, no such host, no route, or the connect timed out), or the CLI is not installed.
- `TARGET_MODEL_UNAVAILABLE`: the server answered but has no such model.
- `TARGET_UNAVAILABLE`: the target's `requiresPath` is missing.

A connection that drops after the request was sent, or a body cut off after the server answered, may have run the request, so it is a `PROVIDER_ERROR` and never falls back. A timeout, bad JSON, a provider error, a busy engine, an account problem, an image or prompt-size error, or a caller that went away never falls back either.

The chain stops at the first hop that can't be used by this request, and the error from the hop before it is returned. That covers a paid hop while `LLM_CAIRN_BLOCK_LIVE_API=1` is set, and a `cli` hop for a key that isn't `self`, wherever in the chain they sit. If a fallback is tried and fails for another reason, its own error is returned.

A request `timeoutMs` covers the whole chain: each hop gets the time left, and when none is left the last error is returned without trying the next hop. Without a request `timeoutMs`, each hop uses its own target's `timeoutMs`, so the worst case is the sum of the hops' timeouts. A timeout never falls back.

When a fallback answers on `/v1/complete`, the response has `fallbackOccurred: true` and `fallbackKind` (the kind that answered). `kind` stays the kind that was requested, and `providerUsed` and `model` describe what ran. The log has one line per step, such as `[kind] light -> local (TARGET_UNREACHABLE)`.

On `/v1/stream` a kind falls back only before the first event is sent, and never once an `openai-compatible` target has answered `200`, even if it sent nothing yet. Stream events carry no `fallbackOccurred` or `fallbackKind`: a streamed fallback shows only in the model of the `response.start` event. A `cli` fallback can't stream and answers 422 `STREAM_UNSUPPORTED`.

With an upstream (`LLM_CAIRN_UPSTREAM_URL`, see [routing.md](routing.md#upstream-with-local-fallback)), a request forwarded to it runs with the upstream's kinds and fallbacks, not the ones in this gateway's kinds file. This gateway's kinds apply only to requests it serves itself.

An example: light jobs go to a GPU box on the home network; when it is off, to a local Ollama whose models live on a removable drive; when that drive is not attached, to the claude CLI.

```json
{
  "light": {
    "type": "openai-compatible",
    "baseUrl": "http://192.168.1.50:1234/v1",
    "model": "your-large-model",
    "timeoutMs": 60000,
    "fallback": "local"
  },
  "local": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "your-small-model",
    "timeoutMs": 60000,
    "requiresPath": "/mnt/models/ollama",
    "fallback": "dev-claude"
  },
  "heavy": {
    "type": "cli",
    "cli": "claude",
    "timeoutMs": 240000
  },
  "dev-claude": {
    "type": "cli",
    "cli": "claude",
    "timeoutMs": 240000
  }
}
```

The startup log shows each kind's `(fallback ...)` and `(needs ...)`. `/v1/capabilities` lists a kind's `fallback`, and reports a kind whose `requiresPath` is missing as `reachable: false` with a `reason`.

## Live API blocking

With `LLM_CAIRN_BLOCK_LIVE_API=1`, a kind whose target is paid is refused with 403 whatever key or mode the request uses. A `cli` target or a local, keyless `openai-compatible` target still runs. A kind never falls back to a paid target while the flag is set.

The startup log has one line per paid kind, so you can see which jobs would spend money.
