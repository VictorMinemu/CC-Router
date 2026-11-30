# OpenRouter-compatible API MVP (`feat/openrouter-mvp`)

**Goal:** Expose an OpenAI-compatible `/v1/chat/completions` API routed by model to Claude Max or ChatGPT/Codex subscriptions, while preserving key auth, quotas, streaming and tools.

**Spec:** `docs/superpowers/specs/2026-11-30-openai-compatible-gateway-design.md`

## Constraints

- Direct subscription transports; no LiteLLM for new routes.
- Claude requests always prepend the mandatory Claude Agent SDK system identity.
- Codex requests use short neutral instructions and official identity headers.
- OpenAI error envelopes on all new routes.
- Existing `/v1/messages`, `/v1/responses`, keys and `proxySecret` remain compatible.

### Task 1: Chat Completions contracts and translators

Create request/response types and translators for messages, images and tools. Tests first.

### Task 2: Claude subscription transport

Translate Chat Completions to Anthropic Messages, apply mandatory identity, forward OAuth, and normalize JSON responses. Tests first.

### Task 3: Codex subscription transport

Translate Chat Completions to Responses, apply Codex headers, and normalize JSON responses. Tests first.

### Task 4: Streaming route

Mount `/v1/chat/completions`, select provider from `model`, translate SSE for both providers, and emit OpenAI chunks. Tests first.

### Task 5: Integration, accounting and documentation

Wire route into server, account usage to keys, verify `/v1/models`, run SDK-compatible HTTP tests, document examples, lint and full suite.

## Definition of done

- OpenAI-shaped non-streaming and streaming chat work for both providers.
- Tools round-trip for both providers.
- Claude identity prefix and Codex headers have contract tests.
- Keys/quotas apply to the new endpoint.
- `npm run lint` and full test suite pass.
