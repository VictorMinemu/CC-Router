## Unreleased

### Breaking

- **Node >= 22.13 (or >= 23.4) is now required.** Key quotas and usage history are stored with
  the built-in `node:sqlite` module. Node 20 is no longer supported.

### Added

- OpenAI-compatible `POST /v1/chat/completions` routed by model to Claude Max
  or ChatGPT/Codex subscriptions, including SSE streaming and function tools.
- Multimodal image inputs for Claude and OpenAI Chat Completions using remote
  URLs or supported base64 data URLs.
- OpenAI-compatible `POST /v1/images/generations` backed by the connected
  ChatGPT/Codex subscription, including Image API SSE streaming.
- Opt-in live subscription smoke suite (`npm run test:live`) for text,
  streaming, tools, and optional image generation.
- OpenRouter-style provider-prefixed model ids through `GET /v1/models`.
- Individual API keys with token quotas over 5-hour, 7-day and 30-day windows,
  managed with `cc-router keys`.
- Usage history persisted to `~/.cc-router/router.db`: raw events for 35 days
  plus hourly rollups kept indefinitely.
- HTTP 429 with `retry-after` and `x-ccrouter-quota-*` headers when a key
  exhausts a window.

### Compatibility

- The shared `proxySecret` keeps working as an unlimited legacy key.
- If the database cannot be opened, the proxy starts in degraded mode: requests
  are still served and the legacy secret still authenticates, without quotas.
