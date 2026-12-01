# Gateway Completeness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete and verify the honest subscription-backed OpenAI-compatible gateway, including multimodal image inputs and evidence-based image output capability.

**Architecture:** Extend the existing translation layer with validated OpenAI content parts, keep provider routing isolated in the existing route modules, and gate image output on a real Codex-backend capability probe. Add opt-in live smoke verification without storing credentials.

**Tech Stack:** TypeScript, Node.js 22, Express, native fetch/streams, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-gateway-completeness-design.md`

## Global Constraints

- Never commit or print access/refresh tokens.
- Use TDD for every behavior change.
- Do not advertise unsupported provider capabilities.
- Preserve existing endpoints and quota accounting.

## Review Focus

- Malformed or unsafe image URLs must fail before provider forwarding.
- Base64 image data must preserve media type and bytes without logging them.
- Streaming provider errors after headers must terminate with an OpenAI error event and `[DONE]`.
- Image output capability must reflect the real backend, not the public OpenAI API docs.
- Live smoke tests must skip cleanly when accounts are absent and never expose credentials.

---

### Task 1: Multimodal content model and translators

**Files:**
- Modify: `src/protocol/chat-completions-types.ts`
- Modify: `src/protocol/anthropic-types.ts`
- Modify: `src/protocol/openai-responses-types.ts`
- Modify: `src/protocol/chat-completions.ts`
- Test: `src/__tests__/chat-completions-protocol.test.ts`

**Interfaces:**
- Produces: validated content part types and `validateChatCompletionRequest(request): string | null`.
- Produces: `chatToAnthropic` and `chatToResponses` mappings for text and image URL/data URL parts.

- [ ] Write failing translation/validation tests for remote images, base64 images, unsupported schemes, and assistant image parts.
- [ ] Run the targeted test and verify expected failures.
- [ ] Implement the minimum types, validator, and translators.
- [ ] Run targeted and full protocol tests.
- [ ] Commit `feat(gateway): support multimodal chat inputs`.

### Task 2: Route validation and streaming hardening

**Files:**
- Modify: `src/proxy/chat-completions-route.ts`
- Test: `src/__tests__/chat-completions-route.test.ts`

**Interfaces:**
- Consumes: `validateChatCompletionRequest` from Task 1.
- Produces: provider calls that receive valid multimodal payloads only.

- [ ] Write failing route tests for invalid content, incremental chunks, midstream errors, usage-only chunks, and public model preservation.
- [ ] Run the targeted tests and verify expected failures.
- [ ] Replace local shallow validation and close streaming edge cases.
- [ ] Run targeted and full route tests.
- [ ] Commit `fix(gateway): validate multimodal requests and streams`.

### Task 3: Image-generation capability probe and endpoint decision

**Files:**
- Create if supported: `src/proxy/images-route.ts`
- Modify: `src/proxy/server.ts`
- Modify: `src/proxy/health.ts` or current health assembly in `src/proxy/server.ts`
- Test if supported: `src/__tests__/images-route.test.ts`
- Otherwise test: existing server/health test files

**Interfaces:**
- Produces: either a verified `/v1/images/generations` route or deterministic `unsupported_capability` behavior and false capability reporting.

- [ ] Run one real Responses `image_generation` tool probe with the configured OpenAI subscription and record only status/event types.
- [ ] Write a failing test for the observed supported/unsupported contract.
- [ ] Implement the smallest honest route/capability behavior.
- [ ] Run targeted tests.
- [ ] Commit `feat(gateway): report verified image capability`.

### Task 4: Live smoke suite and documentation

**Files:**
- Create: `scripts/smoke-subscriptions.mjs`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Produces: `npm run test:live` with redacted summaries for models, text, streaming, and tools on both providers.

- [ ] Write the smoke runner assertions against the running local router; skip missing providers with a nonzero `--require-all` mode.
- [ ] Run it against the configured real Claude and OpenAI accounts.
- [ ] Document exact endpoints, capabilities, limitations, and commands.
- [ ] Commit `test(gateway): add live subscription smoke suite`.

### Task 5: Final verification and release branch

**Files:**
- Modify only files required by discovered failures.

- [ ] Run `npm test` and require all tests to pass.
- [ ] Run `npm run lint` and `npm run build`.
- [ ] Run `npm run test:live -- --require-all` with both providers configured.
- [ ] Run `npm audit` and document unresolved dependency findings without unsafe forced upgrades.
- [ ] Review diff for secrets and `spike-out/` exclusion.
- [ ] Push branch, create PR to `develop`, link it, and merge only when checks are green.
