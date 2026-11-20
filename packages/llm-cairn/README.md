# `@grasshopperpebbles/llm-cairn`

Stateless LLM gateway library: `createEngine({ keys })` → `complete` / `research`.

## Runtime placement

- **Node** and **Electron main** only.
- Do **not** import this package in a renderer / browser bundle. Keys stay in the process that constructs the engine.
- Inject keys via `createEngine({ keys })`. This package never reads `process.env`.

## Electron IPC

Construct the engine in main. Expose narrow methods (`complete`, `research`) over preload — never a generic `runLlm(arbitrary)` passthrough and never the key across the bridge.

## Providers

Provider packages are optional peers. Install only what you need (at minimum `@grasshopperpebbles/llm-cairn-provider-mock` for offline/tests). Missing peers are skipped at runtime.

## Public surface for external consumers

Prefer: `createEngine`, `Engine.complete`, `Engine.research`, and the request/response types. Other exports remain for the in-repo API app.
