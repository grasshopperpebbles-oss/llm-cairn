# Changelog

## 0.3.1

- `deploy/macos/install-service.sh` refuses to install when `node` on PATH is older than 22, instead of installing a job that can't start.

## 0.3.0

- `deploy/macos/`: scripts to run llm-cairn as a launchd login job at a release tag (`install-service.sh`), keep an SSH tunnel open to another machine (`install-tunnel.sh`), and remove either (`uninstall.sh`), with `env.example`. See [docs/macos-service.md](docs/macos-service.md).

## 0.2.1

- The claude CLI's "Failed to authenticate … OAuth access token has expired" now answers 503 `ENGINE_ACCOUNT_UNAVAILABLE` (`signed_out`), not a provider error.

## 0.2.0

For running the gateway on one machine and reaching it from others, and for keeping CLI providers from overloading the machine.

- `LLM_CAIRN_MAX_CLI` (and `LLM_CAIRN_CLI_WAIT_MS`, default 60 s): one limit shared by every request that starts a CLI process. A request that can't get a slot in time gets 503 `ENGINE_BUSY`.
- 503 `ENGINE_ACCOUNT_UNAVAILABLE` with `details.reason` `signed_out` or `usage_limit` when the `claude` CLI can't work for account reasons.
- A CLI process is stopped when its caller disconnects, so abandoned requests don't hold a slot.
- `LLM_CAIRN_HOST` sets the address to listen on (for example `127.0.0.1`).
- `/health` answers `{ ok, service: "llm-cairn", version }`.
- `LLM_CAIRN_UPSTREAM_URL`: upstream with local fallback. `/v1/*` requests go to another llm-cairn while it is healthy, and are served locally only when it can't be reached.
- `LLM_CAIRN_SELF_HOSTS`: extra Host names the `self` key accepts from a loopback socket, for callers in containers.
- Time spent waiting for a CLI slot now counts toward the request's timeout.

## 0.1.0

First public release.

- HTTP gateway with `/v1/complete`, `/v1/stream`, `/v1/research`, `/v1/capabilities` and `/health`.
- Providers: Anthropic, Gemini, OpenAI, Grok, Ollama, OpenAI-compatible endpoints, and a mock provider.
- Modes `auto`, `claude_only`, `gemini_only`, `openai_only`, `router` and `mock`; router picks a model by task and policy.
- Job kinds loaded from `LLM_KINDS_PATH`.
- Per-caller gateway keys in `LLM_CAIRN_API_KEYS`.
- Development-only `self` key, on by default for native installs, off in the image.
- Image `ghcr.io/grasshopperpebbles-oss/llm-cairn` and npm packages under `@grasshopperpebbles`.
