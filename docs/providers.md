# Providers

Each provider is its own package, `@grasshopperpebbles/llm-cairn-provider-<name>`. The server bundles all of them. A provider with a key (or, for local ones, an endpoint) is available; the startup log lists what is.

| Provider | Enabled by | Default model setting | Streaming | Web search (`/v1/research`) |
|---|---|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_MODEL` | no | yes |
| `gemini` | `GOOGLE_API_KEY` | `GEMINI_MODEL` | no | yes |
| `openai` | `OPENAI_API_KEY` | `OPENAI_MODEL` | yes | yes |
| `grok` | `XAI_API_KEY` (endpoint `XAI_BASE_URL`) | `GROK_MODEL` | no | no |
| `ollama` | always constructed; reachable if a daemon answers at `OLLAMA_BASE_URL` | `OLLAMA_MODEL` | no | no |
| `openai-compatible` | `OPENAI_COMPATIBLE_BASE_URL` and `OPENAI_COMPATIBLE_MODEL` | `OPENAI_COMPATIBLE_MODEL` | yes | no |
| `mock` | always | none | yes | yes |

`GET /v1/capabilities` reports which providers can stream and which local runtime is configured.

The `mock` provider returns a deterministic answer and calls nothing. Use it to test your integration (`"mode":"mock"`).

## Per-request keys

A request body may carry `keys: { anthropic, gemini, openai, grok }`. A key sent this way is used for that request in place of the environment key. When `LLM_CAIRN_BLOCK_LIVE_API=1`, a request that carries a cloud key is treated as a live API request and refused.

## OpenAI-compatible endpoints

Point `OPENAI_COMPATIBLE_BASE_URL` at any server that speaks the OpenAI chat API (LM Studio, vLLM, llama.cpp server). Both the base URL and the model are required. `OPENAI_COMPATIBLE_JSON_MODE` selects how JSON output is requested: `json_schema`, `json_object`, or `prompt` (the schema goes into the prompt). The configured model is added to the router's registry as a local model.

## Ollama

`OLLAMA_BASE_URL` defaults to `http://127.0.0.1:11434`. From a container, use the host's address (the compose example sets `http://host.docker.internal:11434`). Ollama is not a target of `auto` or the fixed-provider modes; it is reached by `router` mode.

## Using the packages directly

The core package `@grasshopperpebbles/llm-cairn` exports `createEngine`, the router and the types, if you would rather embed the engine than run the server. The provider packages implement its `LLMProvider` interface.
