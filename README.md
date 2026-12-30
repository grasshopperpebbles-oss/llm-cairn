# llm-cairn

A self-hosted LLM gateway for Anthropic, Gemini, OpenAI, Ollama and more.

llm-cairn is a small HTTP server (TypeScript, Express) that puts one API in front of several model providers. Your applications call `/v1/complete` or `/v1/stream` with their own gateway key. The gateway holds the provider keys, picks a provider and model, and returns one response shape. You run it yourself; nothing is sent anywhere except to the providers you configure.

What it does:

- One request and response shape for Anthropic, Gemini, OpenAI, Grok, Ollama and any OpenAI-compatible endpoint (LM Studio, vLLM, llama.cpp server).
- Modes that pick the provider: a fixed provider, `auto` (Gemini, then Anthropic on failure), a `router` that chooses a model by task and policy, or `mock` for tests.
- Named job kinds (`light`, `heavy`, your own) that map to a target in a JSON file, so callers ask for a kind and you decide what runs it.
- Server-sent-event streaming, JSON-schema output with validation, and a web-search `research` endpoint.
- Per-caller gateway keys, so you can cut off one caller without touching the others.

## Quick start

Make a gateway key first. Every key must be at least 32 characters, and the same value is used to call the gateway:

```sh
export LLM_CAIRN_API_KEYS=$(openssl rand -hex 32)
```

Docker (`-e LLM_CAIRN_API_KEYS` with no value passes the variable you just exported):

```sh
docker run --rm -p 3000:3000 \
  -e LLM_CAIRN_API_KEYS \
  ghcr.io/grasshopperpebbles-oss/llm-cairn:0.4.0
```

Docker Compose (copy the env file first; compose refuses to start without it):

```sh
cp .env.example .env
# edit .env: set LLM_CAIRN_API_KEYS to the same value you exported (echo "$LLM_CAIRN_API_KEYS"), plus any provider keys
docker compose -f compose.example.yml up
```

Native (Node 22 or newer):

```sh
npx @grasshopperpebbles/llm-cairn-server
```

The native server reads settings from `./.env` (if there is one) and from the environment, so the exported key is enough. To use another file, pass `--env-file <path>`:

```sh
npx @grasshopperpebbles/llm-cairn-server --env-file ./my.env
```

`LLM_CAIRN_API_KEYS` is required. Then call the gateway with that key. Mock mode needs no provider key:

```sh
curl http://localhost:3000/v1/complete \
  -H "Authorization: Bearer $LLM_CAIRN_API_KEYS" \
  -H "Content-Type: application/json" \
  -d '{"mode":"mock","user":"Say hello"}'
```

Output:

```json
{"text":"Mock response for prompt: Say hello [66064d0f]","usage":{"inputTokens":3,"outputTokens":12},"providerUsed":"mock","model":"mock-1.0","latencyMs":0,"attemptCount":1,"fallbackOccurred":false}
```

(If you set several keys, or use the `name:key` form, send just the key part of one of them.) To use a real provider, set its key (for example `ANTHROPIC_API_KEY`) and drop `"mode":"mock"`, or choose a mode such as `claude_only`.

Self mode is on by default for a native install and is for local development only. It is not in the Docker image. Before you deploy anywhere, set `LLM_CAIRN_SELF=0`. See [docs/self-mode.md](docs/self-mode.md).

To run it on your own Macs as a background service (with a backup machine and SSH tunnels), see [docs/macos-service.md](docs/macos-service.md).

## Configuration

Copy `.env.example` to `.env`. Empty values count as unset. Details are in [docs/configuration.md](docs/configuration.md).

| Variable | Default | Purpose |
|---|---|---|
| `LLM_CAIRN_API_KEYS` | none, required | Comma-separated gateway keys, each `key` or `name:key`, each at least 32 characters. |
| `LLM_CAIRN_BLOCK_LIVE_API` | `0` | `1` refuses paid provider APIs. |
| `LLM_CAIRN_SELF` | on (native), `0` in the image | The development-only `self` key. Set `0` before deploying. |
| `LLM_CAIRN_SELF_TIMEOUT_MS` | `60000` | Timeout for a `self` request. |
| `PORT` | `3000` | Listen port. |
| `DEFAULT_TIMEOUT_MS` | `30000` | Default request timeout. |
| `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY` | unset | Provider keys. |
| `ANTHROPIC_MODEL`, `GEMINI_MODEL`, `OPENAI_MODEL`, `GROK_MODEL` | `claude-sonnet-4-6`, `gemini-2.5-flash`, `gpt-4.1-mini`, `grok-4` | Default model per provider. |
| `XAI_BASE_URL` | `https://api.x.ai/v1` | xAI endpoint. |
| `OLLAMA_BASE_URL`, `OLLAMA_MODEL` | `http://127.0.0.1:11434`, `llama3.1` | Ollama endpoint and model. |
| `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_MODEL`, `OPENAI_COMPATIBLE_API_KEY` | unset | A generic OpenAI-compatible endpoint. |
| `OPENAI_COMPATIBLE_JSON_MODE` | `json_schema` | `json_schema`, `json_object` or `prompt`. |
| `OPENAI_COMPATIBLE_STREAM_USAGE` | `true` | Set `false` if the endpoint rejects stream usage options. |
| `LLM_KINDS_PATH` | unset | JSON file of job kinds ([docs/kinds.md](docs/kinds.md)). |
| `LLM_REGISTRY_PATH` | unset | JSON model registry that replaces the router defaults. |
| `CLAUDE_CLI_PATH` | `claude` on PATH | Used by the `self` key. |

## API

All routes except `/health` and `/health/live` need a gateway key, sent as `Authorization: Bearer <key>` or `X-Service-Key: <key>`.

| Route | Purpose |
|---|---|
| `POST /v1/complete` | One completion. Send `user` or `messages`, plus a `mode` or a `kind`. Optional `system`, `jsonSchema`, `temperature`, `maxTokens`, `model`, `timeoutMs`, and for `router` mode `task` and `policy`. |
| `POST /v1/stream` | The same request, answered as server-sent events (`response.start`, `content.delta`, `usage`, `response.completed`). |
| `POST /v1/embed` | Embeddings. Send `{ "kind", "input": ["..."] }` (1 to 64 non-empty strings); the kind must go to an `openai-compatible` target. Returns `{ model, dimensions, vectors }` in input order. See [docs/kinds.md](docs/kinds.md#embeddings). |
| `POST /v1/research` | Web-search research that returns JSON matching your `jsonSchema`, with sources. |
| `GET /v1/capabilities`, `GET /v1/capabilities/:id` | What this gateway can do right now, from its configuration; the second form returns one capability. |
| `GET /health` | Liveness, no key needed. Returns `{"ok":true,"version":"..."}`. |

`GET /health/ready` (key required) runs a mock completion to prove auth and routing work. `/v1` is the stable API; breaking changes go to `/v2`. See [docs/routing.md](docs/routing.md) for modes, tasks and policies.

## Providers

Anthropic, Gemini, OpenAI, Grok, Ollama, OpenAI-compatible endpoints and a mock provider. See [docs/providers.md](docs/providers.md).

## Development

```sh
pnpm install
pnpm build
pnpm test
```

`pnpm dev` runs the server with file watching and reads the repository root `.env` if it exists (copy `.env.example`); without one it starts, and then needs `LLM_CAIRN_API_KEYS` in the environment. It needs Node 22.9 or newer.

Node 22 and pnpm 9.12.0.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Made by Grasshopper Pebbles.
