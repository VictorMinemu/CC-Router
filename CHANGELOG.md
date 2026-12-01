## 0.7.0 (2026-12-01)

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
- OpenRouter drop-in compatibility for `/v1/chat/completions`:
  - Dotted Claude model ids (`anthropic/claude-sonnet-4.6`).
  - `stop`, native on Claude and applied by the router where the provider
    cannot (Codex, whitespace-only sequences on Claude).
  - `reasoning` / `reasoning_effort` / `include_reasoning`, with reasoning
    returned as `reasoning` and `reasoning_details` and accepted back in tool
    loops. Claude models without adaptive thinking fall back to a budget.
  - Image generation in chat with `modalities: ["image", "text"]`.
  - PDF and text `file` parts, and `cache_control` passthrough to Claude.
  - Usage details (`cached_tokens`, `cache_write_tokens`, `reasoning_tokens`,
    `cost`), `provider`, `native_finish_reason`, numeric error codes and
    OpenRouter mid-stream error chunks.
- Live model catalog. `GET /v1/models` now carries OpenRouter's model fields
  (`name`, `created`, `context_length`, `architecture`, `top_provider`,
  `supported_parameters`, `pricing`) and `reasoning_efforts`, read from the
  providers' own catalogs. `GET /v1/models/<provider>/<model>` returns one
  model. The image generation model is listed too.
- Model ids are validated against that catalog on `/v1/chat/completions`,
  `/v1/images/generations`, `/v1/responses` and `openai/*` requests on
  `/v1/messages`. Unknown ids get a `404` with `metadata.reason:
  "model_not_found"` and suggestions, and are never sent upstream.
- Bare OpenAI ids (`gpt-6.2-sol`) route to ChatGPT, and `claude/sonnet`,
  `claude/opus`, `claude/haiku`, … resolve to the newest active model of that
  line.
- `modelRouting.imageModels` config lists the accepted image models.
- Individual API keys with token quotas over 5-hour, 7-day and 30-day windows,
  managed with `cc-router keys`.
- Usage history persisted to `~/.cc-router/router.db`: raw events for 35 days
  plus hourly rollups kept indefinitely.
- HTTP 429 with `retry-after` and `x-ccrouter-quota-*` headers when a key
  exhausts a window.

### Changed

- `/v1/chat/completions` responses report the canonical model id
  (`anthropic/claude-sonnet-5-5`) instead of echoing the requested alias.
- `claude/default` and `openai/default` without a configured default return
  `404 default_model_not_configured` instead of failing upstream.
- The Codex CLI model entries in `/v1/models` report the real input modalities,
  reasoning levels and context window.
- The image tool's driver model is chosen from the live OpenAI catalog when the
  default one is not available.

- Error bodies on OpenAI-compatible paths use a numeric `code` equal to the
  HTTP status (OpenRouter style); the former string code is in
  `metadata.reason`.
- The stream usage chunk now has an empty `choices` array, as OpenAI sends it.
- `prompt_tokens` for Claude now includes cache reads and writes.

### Fixed

- `claude/sonnet` and requests without a model pointed at retired models
  (`claude-sonnet-4-5`); `claude/default` never resolved.
- Anthropic model discovery would have returned only the first 20 models (the API default page size).

- Non-streamed ChatGPT answers could come back empty when the Codex backend
  sent its output only as `output_item.done` events.

### Compatibility

- The shared `proxySecret` keeps working as an unlimited legacy key.
- If the database cannot be opened, the proxy starts in degraded mode: requests
  are still served and the legacy secret still authenticates, without quotas.
