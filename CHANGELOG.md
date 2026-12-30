# Changelog

## Unreleased

- `POST /v1/embed`: `{ kind, input: string[] }` (1 to 64 non-empty strings, at most 32,000 characters each and 256,000 in all) returns `{ model, dimensions, vectors }`, one vector per input, in input order. The kind's target must be `openai-compatible`; the gateway calls `{baseUrl}/embeddings`. Uses the same gateway-key auth and live-API guard as `/v1/complete`, and the target's `timeoutMs`, `maxConcurrency` and `requiresPath`. A `cli` or `provider` target answers 400 `KIND_CANNOT_EMBED`; a kind missing from the kinds file answers 503 `KINDS_NOT_CONFIGURED`; upstream failures answer 502 (`PROVIDER_ERROR`, `TARGET_UNREACHABLE`, `TARGET_MODEL_UNAVAILABLE`) or 504 `TARGET_TIMEOUT`. No fallback. See [docs/kinds.md](docs/kinds.md#embeddings).
- `/v1/capabilities` lists an `embeddings` capability: supported when some kind has an `openai-compatible` target.

## 0.4.0

- Kind fallback: a kind's `fallback` names another kind in the kinds file, tried when the target can't run the request (`TARGET_UNREACHABLE`, `TARGET_MODEL_UNAVAILABLE` or `TARGET_UNAVAILABLE`). Chains work; a fallback to a missing kind, to itself or in a cycle stops startup. Never falls back on a timeout or any other error, and never to a paid target while `LLM_CAIRN_BLOCK_LIVE_API=1` is set or to a `cli` target for a key that isn't `self`. On `/v1/stream`, only before the first event. See [docs/kinds.md](docs/kinds.md#fallback).
- `requiresPath` on any kind target: an absolute path that must exist for the target to be used. When it is missing the kind answers 503 `TARGET_UNAVAILABLE` (or falls back) without calling the target.
- Responses: `fallbackOccurred` is `true` when a fallback kind answered, with `fallbackKind` naming it. `kind` stays the requested kind.
- `/v1/capabilities` kinds include `fallback`, and a kind whose `requiresPath` is missing is `reachable: false` with a `reason`.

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
