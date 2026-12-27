# Architecture decision records

Each ADR records one significant decision: the context, the options considered, the decision and its consequences. New ADRs start as `Proposed`. They become `Accepted` when agreed, and are never deleted. A reversed decision gets a new ADR that marks the old one `Superseded`.

| ADR | Title | Status |
|---|---|---|
| [0001](./0001-runtime-as-separate-service.md) | Run the chat runtime as a separate service | Proposed |
| [0002](./0002-redis-optional.md) | Postgres required, Redis optional | Proposed |
| [0003](./0003-ai-sdk-provider-layer.md) | Use the Vercel AI SDK as the provider layer | Proposed |
| [0004](./0004-console-auth-provider.md) | Console authentication behind a provider port, better-auth by default | Accepted, without the Clerk adapter |
| [0005](./0005-license-model.md) | License model | Accepted |

Template: copy any ADR and keep the sections Context, Options, Decision, Consequences.
