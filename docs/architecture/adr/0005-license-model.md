# ADR 0005: License model

| | |
|---|---|
| Status | Accepted |
| Date | 2026-12-08 (accepted 2026-12-08) |
| Related | [v2 architecture §19](../v2.md#19-open-source-packaging-and-release) |

## Context

The README states MIT, but the repository has no `LICENSE` file, so the code is legally all rights reserved today. v2 targets both community self-hosting and enterprise buyers. The license decides who can use, fork and resell aivoy, and whether enterprise features can fund the project.

## Options

1. **MIT for everything.** Maximum adoption and simplicity. Anyone, including cloud vendors, can resell it. No license-based enterprise tier.
2. **Apache-2.0 core with a commercial `ee/` folder (open core).** Core stays permissive and includes an explicit patent grant. SSO/SAML, advanced RBAC, audit export and the eval publish gate live in `ee/` under a source-available commercial license. Same model as PostHog, Cal.com and Langfuse.
3. **AGPL-3.0 core.** Hosted forks must publish changes, which protects against resale. Many companies avoid AGPL dependencies, which slows adoption.
4. **Fair-source or BSL.** Source available, converts to open source after a delay. Not OSI open source, which some users and directories exclude.

## Decision

Option 2. Apache-2.0 for everything outside `ee/`. `ee/` under a commercial license that allows free evaluation and requires a key in production. The SDKs and widget packages are Apache-2.0 so customers can embed them without concern.

## Consequences

- `LICENSE` (Apache-2.0) is at the root, added in v2 M1. `ee/LICENSE` is added with the first `ee/` feature.
- Contributions need a DCO sign-off (or a CLA, if dual licensing of `ee/` requires it).
- Feature placement rule: anything a single team needs to run aivoy is core. Features mainly needed by large organizations go in `ee/`.
- If the project chooses not to pursue a commercial tier, switch to option 1 and drop `ee/`.
