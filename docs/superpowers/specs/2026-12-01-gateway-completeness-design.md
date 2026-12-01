# Gateway Completeness Design

## Intent

Finish the subscription-backed OpenAI-compatible gateway with evidence that distinguishes protocol tests from real provider tests. The gateway must support text, streaming text, function tools, image inputs, honest capability reporting, and image output only when the connected subscription backend accepts it.

## Goals

- Preserve the working Claude Max and ChatGPT/Codex subscription routes.
- Accept OpenAI Chat Completions multimodal content (`text` and `image_url`) and translate it for Claude Messages and OpenAI Responses.
- Preserve incremental text/tool streaming, finish reasons, usage, and OpenAI error envelopes.
- Probe image generation through the connected Codex Responses backend. If supported, expose an OpenAI-compatible image route; if rejected, expose no false capability and return a deterministic unsupported-capability error.
- Add automated protocol/integration tests plus an opt-in live smoke suite for both configured providers.
- Document exact supported and unsupported API surface.

## Non-goals

- Pretending Claude can generate images.
- Using a paid OpenAI API key that the user has not configured.
- Claiming complete OpenRouter parity (audio, embeddings, moderation, billing marketplace, every provider).
- Storing image bytes or prompts on disk.

## Constraints

- Node.js >= 22.5, Express, native `fetch`, Vitest, and existing account storage.
- Subscription credentials remain outside the repository and must never appear in test snapshots or logs.
- Every product change follows red-green-refactor.
- Existing `/v1/messages`, `/v1/responses`, `/v1/chat/completions`, key quotas, and streaming behavior remain compatible.

## Approaches

1. **Pretend full parity by proxying arbitrary paths.** Rejected: it exposes unsupported capabilities and leaks provider-specific failures.
2. **Add a paid API-key image provider.** Viable later, but rejected for this milestone because no API key or billing authorization is configured.
3. **Capability-driven subscription gateway (selected).** Implement image inputs now, probe the connected Codex backend for image generation, and expose output generation only when proven. This is honest, testable, and preserves the subscription-only product.

## Design

### Multimodal messages

`ChatMessage.content` becomes either a string, `null`, or an array of OpenAI content parts. User text maps to Anthropic text blocks / Responses input text. `image_url` maps to Anthropic URL or base64 image source and Responses `input_image`. Assistant output remains text/tool calls because neither route currently returns Chat Completions image parts.

Invalid roles, content parts, data URLs, and URL schemes fail before any provider call with an OpenAI `invalid_request_error`.

### Image generation capability

A real probe sends an `image_generation` tool through the connected Codex Responses backend. The result is recorded in documentation and tests as evidence. An image endpoint is added only if the probe returns image output. Otherwise `/v1/images/generations` returns `501 unsupported_capability` and health reports image generation as false.

### Testing

- Unit tests pin both translation directions and validation.
- Route tests pin error envelopes, usage, incremental text, tool deltas, and multimodal forwarding.
- A shell-driven live smoke command exercises Claude and OpenAI text, streaming, and tools without committing credentials.
- Image generation is tested live only once with a tiny prompt and automated with mocked provider fixtures afterward.

## Success criteria

- Full test suite, TypeScript lint, and production build pass.
- Real Claude and OpenAI text/stream/tool calls pass against configured accounts.
- A real image-generation probe determines and documents actual subscription support.
- README and health output never advertise a capability that was not implemented and verified.
