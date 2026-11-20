# `@grasshopperpebbles/llm-cairn-provider-openai-compatible`

Provider package for `@grasshopperpebbles/llm-cairn`. Node / Electron main only.

One adapter for any server speaking OpenAI **Chat Completions** at a configurable
base URL. The endpoint is operator configuration, not a code change:

| Runtime | `baseURL` |
| --- | --- |
| LM Studio | `http://127.0.0.1:1234/v1` |
| Ollama (compatibility layer) | `http://127.0.0.1:11434/v1` |
| Another host on the LAN | `http://<host>:<port>/v1` |

`baseURL` and `model` are required — there is no correct default for a portable
endpoint, so construction fails closed rather than guessing where to send
inference. `apiKey` is optional and sent as a bearer token when present.

Environment fallbacks: `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_MODEL`,
`OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_STREAM_USAGE`.

Not to be confused with `llm-cairn-provider-openai`, which targets OpenAI's **Responses**
API. Local servers do not implement it; `/chat/completions` is the surface they
share.

Default timeout is 120s rather than the 30s used by cloud-facing providers,
because a cold local start pays model load before the first token.

`supportsWebSearch()` is `false`: a compatible endpoint is not assumed to be
grounded.

## Structured output

Compatible servers do not agree on `response_format`, and disagreeing is a 400
rather than a graceful degrade. `jsonMode` (or `OPENAI_COMPATIBLE_JSON_MODE`)
selects the form:

| `jsonMode` | Sends | Verified against |
| --- | --- | --- |
| `json_schema` (default) | strict `json_schema` | **LM Studio and Ollama**, 2026-09-17 |
| `json_object` | `{ type: "json_object" }` | **Ollama** 2026-09-17. LM Studio **rejects** it: `400 'response_format.type' must be 'json_schema' or 'text'` |
| `prompt` | nothing | Escape hatch for a server supporting neither |

The default is the only form both verified servers accept, which is why it is the
default. `json_object` exists for an endpoint that implements only the older form.

The schema is inlined in the prompt in every mode, so a server that ignores
`response_format` still receives the contract.

## Streaming and token usage

`stream()` sends `stream_options: { include_usage: true }`, because Chat
Completions omits `usage` from a stream unless the request asks for it. The
server then appends a final frame carrying token counts.

**Verified 2026-09-18** against LM Studio (`inputTokens: 32, outputTokens: 226`)
and Ollama (`inputTokens: 26, outputTokens: 52`).

Set `streamUsage: false` (or `OPENAI_COMPATIBLE_STREAM_USAGE=false`) for a server
that rejects the field — losing streaming to a 400 is worse than losing usage.
The option exists for the same reason `jsonMode` does: this adapter is for
servers it has not met. The field is never sent on the non-streaming path, where
`usage` is in the response body already.
