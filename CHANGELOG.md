# Changelog

## 0.1.0

First public release.

- HTTP gateway with `/v1/complete`, `/v1/stream`, `/v1/research`, `/v1/capabilities` and `/health`.
- Providers: Anthropic, Gemini, OpenAI, Grok, Ollama, OpenAI-compatible endpoints, and a mock provider.
- Modes `auto`, `claude_only`, `gemini_only`, `openai_only`, `router` and `mock`; router picks a model by task and policy.
- Job kinds loaded from `LLM_KINDS_PATH`.
- Per-caller gateway keys in `LLM_CAIRN_API_KEYS`.
- Development-only `self` key, on by default for native installs, off in the image.
- Image `ghcr.io/grasshopperpebbles-oss/llm-cairn` and npm packages under `@grasshopperpebbles`.
