# @grasshopperpebbles/llm-cairn-server

The llm-cairn gateway server: one HTTP API (`/v1/complete`, `/v1/stream`, `/v1/embed`, `/v1/research`) in front of Anthropic, OpenAI, Gemini, Grok, Ollama, OpenAI-compatible endpoints and local CLIs. You run it yourself.

Needs Node 22 or newer.

```sh
export LLM_CAIRN_API_KEYS=$(openssl rand -hex 32)
npx @grasshopperpebbles/llm-cairn-server
```

It reads settings from `./.env` or from the file named by `--env-file <path>`. `LLM_CAIRN_API_KEYS` is required.

Full documentation, configuration, the API, job kinds and self mode: https://github.com/grasshopperpebbles-oss/llm-cairn

Apache-2.0. See the LICENSE and NOTICE files in this package.
