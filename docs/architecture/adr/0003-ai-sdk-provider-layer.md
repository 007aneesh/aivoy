# ADR 0003: Use the Vercel AI SDK as the provider layer

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-08 |
| Related | [v2 architecture §10](../v2.md#10-llm-gateway) |

## Context

v1 hand-writes streaming adapters over raw `fetch` for OpenAI-compatible APIs, Anthropic and Gemini, twice (browser package and cloud). They lack finish-reason handling, typed errors and stall timeouts, and model quirks leak into the engine. Every new provider or API change means more parsing code to maintain.

## Options

1. **Keep and harden hand-written adapters.** Full control, no dependency. Ongoing cost for every provider and API change. We would rebuild what existing libraries already do.
2. **Vercel AI SDK Core (`ai` + `@ai-sdk/*`) behind our `ModelPort`.** Broad provider coverage (OpenAI, Anthropic, Google, xAI, Groq, Mistral, Bedrock, Azure, OpenAI-compatible), normalized streaming, tool calls, usage and finish reasons. Apache-2.0. Active maintenance.
3. **External gateway (LiteLLM proxy).** Many providers, but adds a separate Python service to every install.
4. **Official vendor SDKs per provider.** Accurate per provider, but we still write and maintain the normalization layer.

## Decision (proposed)

Option 2. `packages/llm` wraps the AI SDK behind `ModelPort` and adds our own middleware: timeouts, retry, fallback chain, circuit breaker, prompt-cache markers, cost metering, tracing and model-family plugins.

## Consequences

- Provider parsing code is deleted from the repo.
- The rest of the system depends on `ModelPort`, not on the AI SDK, so a provider can still get a direct adapter if needed.
- AI SDK upgrades are covered by provider tests with recorded streams.
- Provider-specific options pass through `providerOptions` where the normalized interface lacks them.
