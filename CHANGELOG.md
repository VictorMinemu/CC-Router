## 0.9.0 (2026-12-03)

### Added

- A web dashboard at `/cc-router/status` with hourly and daily traffic, token
  usage, recent requests, and Claude and Codex subscription limits.
- A dashboard access link generated on startup. `cc-router status --web` prints
  the link with the detected network address or a configured public URL. Opening
  it starts a seven-day browser session. Links and sessions rotate on restart.
- Local API-key metrics for request counts, total tokens, and output tokens per
  second. The dashboard uses its own SQLite reader to keep report queries off
  the proxy's event loop.
- Aggregate AI usage reports in Aptabase by four-hour UTC window and access type.
  Reports omit persistent identifiers and can be turned off with
  `"usageTelemetry": false` in `~/.cc-router/telemetry.json`.

## 0.8.3 (2026-12-02)

Fixes found by running the official Anthropic and OpenAI SDKs, Claude Code and the
Codex CLI against a production server.

### Fixed

- **`/v1/responses` without `stream: true` returned the raw event stream** instead of a
  Response object, so the OpenAI SDK's `responses.create()` failed. The ChatGPT backend
  always streams; the stream is now collected into the Response object, and a failed or
  cut-off stream becomes an OpenAI error (`400 context_length_exceeded` when the input
  is too long). Codex CLI, which always streams, was not affected.
- **An unknown bare model id on `/v1/messages` (`gpt-no-such-model`) answered
  `503 overloaded_error` "No Claude account"** when the server had no Claude accounts.
  It now answers `404 not_found_error` with suggestions.
- **`/v1/messages` and `/v1/responses` with OpenAI models almost never hit the prompt
  cache.** The ChatGPT backend keeps a conversation's cache on one host and picks it by
  the `session-id` header, which Codex sends and the proxy dropped. The proxy now sends
  the client's session (Codex's `session-id`, Claude Code's `x-claude-code-session-id`,
  or `prompt_cache_key`), or one per API key. Measured against the backend: from the
  second turn ~99% of a repeated prefix is cached, against 0% without it.

## 0.8.2 (2026-12-01)

The Anthropic Messages API (`/v1/messages`) with ChatGPT models now behaves like the
real API, so Anthropic SDKs and Claude Code work with them. `/v1/responses` follows the
OpenAI API more closely for Codex clients.

### Fixed

- **`input_tokens` was always 0 when streaming from an OpenAI model**, so Claude Code
  could not track its context. `message_start` now carries an estimate and
  `message_delta` the real count, with `cache_read_input_tokens`.
- **A bare OpenAI model id or alias on `/v1/messages` (`gpt-6.2-sol`, `codex`) still went
  to the Claude pool.** It now goes to OpenAI.
- **A response cut off by `max_tokens` failed with a 502.** It now ends with
  `stop_reason: "max_tokens"`, streaming or not.
- **Malformed requests and OpenAI errors came back as `502 api_error`**, which clients
  retry. A malformed request now gets `400 invalid_request_error` before reaching
  OpenAI, and an OpenAI error keeps its status and message in the Anthropic error shape.
- `/v1/messages/count_tokens` failed for OpenAI models. It now returns an estimate.
- **A conversation larger than the OpenAI model's context window failed with a generic
  error.** It now gets Anthropic's `prompt is too long` error, which Claude Code answers
  by compacting the conversation and retrying.
- Streams from OpenAI models send `ping` events while the model reasons, so clients
  that abort a silent stream no longer cut long answers off.
- Anthropic server tools (`web_search`, `web_fetch`, code execution) were silently
  dropped and the model answered without them. They now get a 400 explaining why.
- Errors use the standard error types: no account available is `overloaded_error` on
  `/v1/messages` and `server_error` on `/v1/responses`.
- Gateway usage separates cached input tokens from new ones, as for Claude.

### Added

- `/v1/messages` with OpenAI models maps `tool_choice`, `disable_parallel_tool_use`,
  `output_config.effort` and `thinking`, mid-conversation `system` messages, PDF and
  text documents, and images returned inside `tool_result`.
- `/v1/responses` accepts `input` as a plain string, and returns errors as the OpenAI
  error object. A Claude model there gets a 400 pointing to `/v1/messages`.

## 0.8.1 (2026-12-01)

### Fixed

- **Streaming from an OpenAI model through `/v1/messages` returned an empty answer to
  Anthropic SDK clients such as Claude Code.** The stream had no SSE `event:` names,
  which the SDKs require. Each event is now named after its type.
- A bare OpenAI model id or alias (`gpt-6.2-sol`, `codex`) sent to `/v1/messages`
  with no Claude account connected went to the empty Claude pool and failed with
  `token pool is empty`. It now goes to OpenAI.
- Requests served by OpenAI accounts now count toward the request, error and token
  totals in `/cc-router/health` and the dashboard.

## 0.8.0 (2026-12-01)

### Added

- `cc-router accounts login`: sign in to a Claude account with a code. Open the link
  on any device and paste the code back, so it works over SSH on a server. The router
  gets its own login instead of sharing Claude Code's.
- `--id <id>` on `accounts login` and `accounts login-openai` re-authenticates an
  existing account and keeps its settings.
- The proxy reloads `accounts.json` within a few seconds. Accounts added, removed or
  re-authenticated with the CLI apply without a restart.
- `accounts list` and `/cc-router/health` show `needs login` with the command that
  fixes it, and the last refresh error.

### Fixed

- **OpenAI accounts stopped working once their first access token expired.** The
  refresh request was missing `client_id`, so OpenAI rejected every refresh.
- **Removed accounts came back, and new or re-authenticated accounts were lost.** The
  proxy wrote its in-memory account list over `accounts.json` on every Claude token
  refresh, on shutdown and before an auto-update. Each write now updates one record
  only, and a record removed from disk is never recreated.
- A malformed `accounts.json` no longer empties the running pool. The proxy keeps its
  current accounts and logs the error.
- An OpenAI account whose refresh token is rejected is skipped while another account
  can serve, instead of failing its share of requests.
- OpenAI accounts now report request counts in `accounts list` and the health endpoint.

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
