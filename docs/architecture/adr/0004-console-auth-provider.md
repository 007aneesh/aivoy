# ADR 0004: Console authentication behind a provider port, better-auth by default

| | |
|---|---|
| Status | Accepted 2026-12-27, with one change: Clerk is removed, not kept as an adapter |
| Date | 2026-12-08 |
| Related | [v2 architecture §7](../v2.md#7-identity-and-access) |

## Context

v1 uses Clerk for sign-in and maps Clerk organizations to tenants. Self-hosters must create a Clerk account and send their users' identities to a third party, which blocks air-gapped and many enterprise deployments. Enterprise buyers also expect OIDC and SAML SSO.

## Options

1. **Keep Clerk only.** No work. Blocks self-hosting without a Clerk account.
2. **better-auth as the only provider.** Self-contained, runs on our Postgres, supports email, OAuth, OIDC, organizations and plugins. Drops existing Clerk users.
3. **`AuthProvider` port with better-auth as the default and Clerk as an adapter.** Self-hosters need nothing external. The managed cloud can keep Clerk during migration.
4. **Auth.js.** Mature, but organization and role support needs more custom work than better-auth.

## Decision

**2026-12-27:** option 3's port with option 2's result. better-auth signs people in, behind the `AuthProvider` port. Clerk goes once its users have moved, so there is one sign-in to test and secure. See the [plan](../own-sign-in-plan.md). The text below is the original proposal.

### Original proposal

Option 3. The console depends on an `AuthProvider` interface (`getSession`, `listOrganizations`, `getMembership`, hooks for user and org lifecycle). better-auth is the default adapter. Clerk is a supported adapter. SAML ships in the enterprise tier (see ADR 0005). Roles and permissions live in aivoy's own tables, not in the auth provider.

## Consequences

- Self-hosted installs run with no external auth service.
- v1 users on Clerk keep working through the Clerk adapter. Migration to better-auth is optional.
- `authorize(actor, action, resource)` is independent of the auth provider.
- Two adapters to test. The auth contract has its own test suite run against both.
