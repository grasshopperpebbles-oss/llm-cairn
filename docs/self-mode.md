# Self mode (development only)

Self mode lets a developer's own signed-in assistant CLI answer requests while they build and test, like a mock API backed by a real model. It is a local development tool. It is not a way to serve production traffic, and it is not a way to share one person's CLI sign-in with other users or services.

## How it works

Send the literal key `self` as the gateway key:

```sh
curl http://localhost:3000/v1/complete \
  -H "Authorization: Bearer self" \
  -H "Content-Type: application/json" \
  -d '{"user":"Say hello"}'
```

- On `/v1/complete`, a request without a `kind` is answered by the local `claude` CLI, run headless, signed in as the local user. `"mode":"mock"` is still answered by the mock provider.
- On `/v1/stream`, the `self` key does not run the CLI. A `self` request there must send `"mode":"mock"` or a `kind`; anything else gets 400 `INVALID_REQUEST`. A `cli` kind cannot stream and returns 422 `STREAM_UNSUPPORTED`, so streaming needs `mock` or a kind whose target can stream (see [kinds.md](kinds.md)).
- A kind whose target is `type: "cli"` (`claude`, `codex` or `cursor-agent`) runs that CLI on `/v1/complete`, and only a `self` request may use it.
- The CLI runs with a filtered environment, so it never sees the gateway's provider keys. It runs from an empty temporary directory.
- When the `claude` CLI is signed out or at its usage limit, `/v1/complete` answers 503 `ENGINE_ACCOUNT_UNAVAILABLE` with `details.reason` set to `signed_out` or `usage_limit` (for the plain `self` path and for `cli` kinds that run `claude`). The request itself was fine: wait, fix the sign-in or let the limit reset, then send it again.
- Self requests are not blocked by `LLM_CAIRN_BLOCK_LIVE_API=1`, because they do not call a paid API. (A kind whose target is a paid API is still refused by the block.)

Routes that accept the `self` key: `/v1/complete`, `/v1/stream` (as above) and `/v1/capabilities` (including `/v1/capabilities/:id`). `/v1/research` and `/health/ready` need a real gateway key and return 401 for `self`.

## Rules

- **On by default** for a native install (`npx @grasshopperpebbles/llm-cairn-server`), so the first thing a developer tries works. The startup log says self mode is on, loopback only, development only.
- **Loopback only.** The `self` key is accepted only when the connection comes from this machine (`127.0.0.1` or `::1`).
- **Refused from a web page.** A page in the developer's browser connects from loopback too, so the socket alone is not enough. The `self` key is refused with 401 when the request has an `Origin` header that is not a loopback origin (`http://localhost`, `http://127.0.0.1` or `http://[::1]`, any port, http or https), when `Sec-Fetch-Site` is present with any value other than `same-origin` or `none`, or when the `Host` header is not `localhost`, `127.0.0.1` or `[::1]` (any port), or a name listed in `LLM_CAIRN_SELF_HOSTS` (see [configuration.md](configuration.md); for container host names such as `host.docker.internal` only). The Host check closes DNS rebinding, where an attacker's domain is pointed at `127.0.0.1`. `curl`, scripts and other server-side or CLI callers on this machine send none of these and pass. A browser front end, including one served from `localhost` on another port (the browser sends `Sec-Fetch-Site: same-site`), is refused with 401 and must use a real gateway key. `self` is for non-browser local callers. Real gateway keys are not affected, and CORS stays open for them.
- **Preflights.** The gateway still answers a cross-origin CORS preflight (it cannot see the key in a preflight), but a preflight carries no data and the actual request, with its `Origin`, is what the checks above refuse. A page cannot read a response it was refused, so the preflight does not matter for `self`.
- **Refused behind a proxy that says so.** A request that carries `X-Forwarded-For`, `Forwarded` or `X-Real-IP` (even empty) is refused, because a reverse proxy on the same host connects from loopback. The setting does not depend on `trust proxy`.
- **The header checks are best effort.** The proxy and browser checks only see headers. A reverse proxy, SSH tunnel, tunnel agent or plain TCP forwarder (`socat` and similar) that adds none of those headers, for example an nginx `proxy_pass http://127.0.0.1:3000;` with no `proxy_set_header` lines, makes remote requests look local, and they can then use `self`. On any host that other machines can reach, `LLM_CAIRN_SELF=0` is the only real protection.
- **Turn it off before deploying.** Set `LLM_CAIRN_SELF=0` in any environment that is not your own development machine. `LLM_CAIRN_SELF_TIMEOUT_MS` sets the timeout, and `CLAUDE_CLI_PATH` points at the `claude` binary.
- **Not available in the Docker image.** The CLIs and their sign-ins live on the host, and requests into a container do not arrive from loopback. The image sets `LLM_CAIRN_SELF=0`, and the compose file pins it. Self mode needs the native install. If you set `LLM_CAIRN_SELF=1` in a container anyway, requests normally arrive from the container network, not loopback, so the `self` key is refused with 401.

## What the vendors' terms say

Read this as a summary, not legal advice. The wording below is from the pages as read on 2026-11-20. Terms change, so check the sources yourself and make your own decision about whether your use is allowed.

- **Claude Code (Anthropic).** The legal and compliance page says OAuth authentication "is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications." It says developers building products or services "should use API key authentication", and that Anthropic "does not permit third-party developers to ... route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." The Consumer Terms restrict accessing the services "through automated or non-human means, whether through a bot, script, or otherwise", except via an Anthropic API key or where Anthropic explicitly permits it.
  Sources: https://code.claude.com/docs/en/legal-and-compliance and https://www.anthropic.com/legal/consumer-terms
- **Codex CLI (OpenAI).** The Codex docs describe running Codex from scripts and CI, and say "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs." and "API keys are still the recommended default for automation." They offer ChatGPT sign-in as an option for trusted runners. A ChatGPT sign-in comes under OpenAI's Terms of Use for individuals, and API use comes under the Business Terms. The Terms of Use say you "may not share your account credentials or make your account available to anyone else", and prohibit, among other things, to "modify, copy, lease, sell or distribute any of our Services" and to "automatically or programmatically extract data or Output". They do not say whether that last clause covers running Codex from a script.
  Sources: https://developers.openai.com/codex/auth, https://developers.openai.com/codex/noninteractive, https://openai.com/policies/terms-of-use/ and https://openai.com/policies/eu-terms-of-use/
- **Cursor agent CLI.** The Cursor docs say "Use Cursor CLI in scripts and automation workflows" and show an API key for scripts. Cursor's Terms of Service prohibit, among other things, to "rent, lease, lend, or sell the Service" and to "harvest, scrape, or extract data from the Service".
  Sources: https://cursor.com/docs/cli/headless and https://cursor.com/terms-of-service

None of these sources describes serving other people's or production traffic through a personal subscription sign-in, and this project does not support that. Use self mode only for your own development on your own machine. For anything deployed, use provider API keys.
