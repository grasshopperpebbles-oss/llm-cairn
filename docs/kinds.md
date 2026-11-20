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

A kind's response has the usual fields plus `kind`, and `providerUsed` names what answered. `/v1/capabilities` lists each configured kind and whether its target is reachable (not checked for paid provider targets, which would cost money to probe).

## Live API blocking

With `LLM_CAIRN_BLOCK_LIVE_API=1`, a kind whose target is paid is refused with 403 whatever key or mode the request uses. A `cli` target or a local, keyless `openai-compatible` target still runs.

The startup log has one line per paid kind, so you can see which jobs would spend money.
