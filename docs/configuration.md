# Configuration

The gateway reads environment variables. The native server loads them from `./.env`, or from the file named by `--env-file <path>` (an explicit file that is missing is an error). The Docker image and compose file read them from the container environment or `env_file`. [.env.example](../.env.example) lists every setting. An empty value counts as unset.

## Gateway settings

| Variable | Default | Notes |
|---|---|---|
| `LLM_CAIRN_API_KEYS` | none | Required. Comma-separated entries, each `key` or `name:key`. Every key must be at least 32 characters, keys must be unique, and names (lowercase letters, digits, dashes) must be unique. The server exits at startup if the list is empty or a key is too short. |
| `LLM_CAIRN_BLOCK_LIVE_API` | `0` | `1`, `true`, `yes` or `on` refuses paid provider APIs with a 403 (`LIVE_API_BLOCKED`). Mock mode and the `self` key still work. A router request is refused when a cloud key is set in the environment or sent in the body, or when the `OPENAI_COMPATIBLE_*` endpoint counts as paid (it has an API key, or its host is not local; the same rule kinds use). A local, keyless OpenAI-compatible endpoint still works. A cost-safety switch for development. |
| `LLM_CAIRN_SELF` | on | See [self-mode.md](self-mode.md). Set `0` before deploying. The image sets it to `0`. |
| `LLM_CAIRN_SELF_HOSTS` | none | Comma-separated extra `Host` names (no port, no scheme) that the `self` key's Host check accepts besides `localhost`, `127.0.0.1` and `[::1]`. Meant only for container host names such as `host.docker.internal`, used when a caller in a container reaches a gateway on its host. The connection must still come from loopback, and the proxy-header and `Origin` checks still apply. Warning: every name listed is a name a web page could point at this machine (DNS rebinding), so list only names that cannot resolve to `127.0.0.1` from a browser on this machine, and never a public domain. At startup the gateway prints which names it added. Unset means only the loopback names. |
| `LLM_CAIRN_SELF_TIMEOUT_MS` | `60000` | Timeout for a `self` request that sends no `timeoutMs`. |
| `LLM_CAIRN_MAX_CLI` | unlimited | Most CLI processes running at once, shared by the `self` key and every CLI kind (each kind's own `maxConcurrency` still applies inside it). Unset or `0` means unlimited. |
| `LLM_CAIRN_CLI_WAIT_MS` | `60000` | How long a request waits for a free CLI slot. Past that the gateway answers `503` with code `ENGINE_BUSY` and never starts the process. |
| `PORT` | `3000` | Listen port (1 to 65535). |
| `LLM_CAIRN_HOST` | all interfaces | Address to listen on, e.g. `127.0.0.1` to accept only local connections. |
| `LLM_CAIRN_UPSTREAM_URL` | none | Another llm-cairn (`http://` or `https://`) to pass `/v1/*` requests to while it is healthy; this gateway serves them itself when it is not. A user name, password, query or fragment in the URL stops startup with an error. See [routing.md](routing.md#upstream-with-local-fallback). Unset means off. |
| `DEFAULT_TIMEOUT_MS` | `30000` | Default provider timeout. Ollama and OpenAI-compatible calls get a longer floor to allow a cold model load. |

Flags accept `1/true/yes/on` and `0/false/no/off`; anything else stops startup with an error.

## Gateway keys

Callers send a key as `Authorization: Bearer <key>` or `X-Service-Key: <key>`. Name a key (`reports:...`) and the name is the caller name used in logs; an unnamed key is identified by a short fingerprint (`key-` and 8 hex characters of its hash). Key values are never logged. To cut a caller off, remove its key from the list and restart.

```
LLM_CAIRN_API_KEYS=reports:0123456789abcdef0123456789abcdef,search:fedcba9876543210fedcba9876543210
```

Use random keys, for example `openssl rand -hex 32`.

## Provider settings

See [providers.md](providers.md) for which provider each variable enables. The model defaults below are the ones built into the code and the ones in `.env.example`; a request's `model` field overrides them.

| Variable | Default |
|---|---|
| `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY` | unset |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-6` |
| `GEMINI_MODEL` | `gemini-2.5-flash` |
| `OPENAI_MODEL` | `gpt-4.1-mini` |
| `GROK_MODEL` | `grok-4` |
| `XAI_BASE_URL` | `https://api.x.ai/v1` |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | `llama3.1` |
| `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_MODEL` | unset; both are needed to enable the provider |
| `OPENAI_COMPATIBLE_API_KEY` | unset |
| `OPENAI_COMPATIBLE_JSON_MODE` | `json_schema` (also `json_object`, `prompt`) |
| `OPENAI_COMPATIBLE_STREAM_USAGE` | `true`; set `false` if the endpoint rejects stream usage options |

## Files

| Variable | Purpose |
|---|---|
| `LLM_KINDS_PATH` | JSON file of job kinds. See [kinds.md](kinds.md). |
| `LLM_REGISTRY_PATH` | JSON array of model registry entries that replaces the router's built-in list. See [routing.md](routing.md). The server exits if the file cannot be loaded. |
| `CLAUDE_CLI_PATH` | Path to the `claude` binary for the `self` key. Defaults to `claude` on PATH. |

## Docker

Inside a container, `127.0.0.1` is the container itself. `compose.example.yml` points `OLLAMA_BASE_URL` at `http://host.docker.internal:11434` and maps `host.docker.internal` to the host so a container can reach an Ollama daemon on the host. It also pins `LLM_CAIRN_SELF` to `0`, because a value set under `environment` outranks `env_file`.

Compose requires the env file to exist:

```sh
cp .env.example .env
docker compose -f compose.example.yml up
```

The image runs as a non-root user, listens on port 3000 and has a health check on `/health`.

## Startup log

At startup the gateway prints which providers are available, whether live API use is allowed (and, when it is blocked, whether a cloud key or a paid `OPENAI_COMPATIBLE_*` endpoint keeps router off), whether the `self` key is on, and which kinds are loaded. It never prints key values. If a variable from the pre-release `LLM_ENGINE_*` names is still in the environment, it prints one `[config] WARNING` line naming each such variable (never its value), saying it is ignored and which `LLM_CAIRN_*` variable replaces it.

## Request log

After a request passes authentication, the gateway prints one line when the response finishes:

```
[request] POST /v1/complete 200 caller=reports 12ms
```

The fields are the method, the path (without its query string), the HTTP status, the caller name (`self` for the self key) and the duration. Requests refused by authentication (401) are not logged, and nothing else about a request is logged: no key, header, body or query string. When live API use is blocked, the refusal line also names the caller: `Live provider API use is blocked on this gateway (LLM_CAIRN_BLOCK_LIVE_API=1). caller=reports`.
