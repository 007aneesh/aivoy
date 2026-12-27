# M2 implementation plan: data model and console core

| | |
|---|---|
| Status | Built |
| Date | 2026-12-08 |
| Design | [v2 architecture §7, §10.5, §12, §22](./v2.md#22-milestones) |

## Scope

From the milestone table: organizations, RBAC, environments, assistants with draft and publish, credentials with a `KeyProvider`, audit log, v1 data migration.

Exit criteria:
- Publishing creates an immutable version.
- Rollback takes effect for live chat immediately.
- Existing v1 data migrates in place and keeps working.

## Decisions agreed for M2

| Question | Decision |
|---|---|
| Who owns membership and roles | **aivoy.** Members, roles and invites live in aivoy tables. Clerk only authenticates, behind an `AuthProvider` port. Invites are shareable links, so no email service is needed. |
| How v1 data moves | **In-place SQL migrations.** Rename and extend existing tables and backfill new ones in one transaction. No copy script. |
| What `/embed/v1/chat` reads | **The active published version** of the token's environment. Edits go live only on publish. Rollback is immediate. |
| Environments | **Development and Production** for every organization, each with its own release pointer and publishable keys. Existing tokens attach to Production. |

## Data model changes (migration 0005)

Renames, keeping all data:

| v1 | v2 |
|---|---|
| `tenants` | `organizations` (`clerk_org_id` kept as `legacy_clerk_org_id`, nullable) |
| `tenant_id` columns | `organization_id` |
| `integration_tokens` | `publishable_keys` (+ `environment_id`) |
| `usage_events.token_id` | `usage_events.key_id` |

New tables:

| Table | Purpose |
|---|---|
| `users` | One row per authenticated person: `auth_provider`, `auth_subject` (unique pair), `email`, `name`, `last_seen_at`. |
| `memberships` | `(organization_id, user_id)` primary key, `role`. |
| `invites` | Shareable link invites: `token_hash` (SHA-256, the token itself is never stored), `role`, `expires_at`, `accepted_by`, `revoked_at`. |
| `environments` | `development` and `production` per organization, `active_version_id` pointer. |
| `assistant_versions` | Immutable snapshots: `version` (monotonic per assistant), `snapshot` JSONB, `schema_version`, `note`, `created_by`. A trigger rejects `UPDATE`. |
| `releases` | History of every pointer move: `environment_id`, `version_id`, `action` (`publish`, `promote`, `rollback`), `actor`, `created_at`. |
| `audit_events` | Append-only: actor, action, target, metadata (no secrets), IP, user agent. |

Changed:
- `assistants` stays the editable **draft**. `updated_at` and `updated_by` columns are added.
- `provider_credentials` gains `wrapped_key`, `key_provider` and `key_id` for envelope encryption. Legacy rows keep working until `aivoy secrets rewrap` converts them.

Backfill, inside the migration:
1. For each organization, create both environments.
2. For each personal organization (`personal_<userId>`), create the user and an `owner` membership.
3. For each organization, build version 1 from the current assistant row, the enabled tools and the credential the chat path resolves today. Release it to **both** environments, so live behavior does not change.
4. Attach every existing token to Production.

Team organizations backed by a Clerk org have no member list in aivoy. The Clerk adapter bridges them on first visit:
- If the signed-in user's active Clerk org matches `legacy_clerk_org_id`, they get a membership.
- Clerk `org:admin` maps to `admin`. Any other Clerk role maps to `editor`.
- The first bridged admin becomes `owner` when the organization has no owner yet.

## RBAC

Roles: `owner`, `admin`, `editor`, `analyst`, `viewer`. One pure function, `authorize(role, action)` in `packages/core`, used by every server action. The full matrix is unit-tested.

| Action | owner | admin | editor | analyst | viewer |
|---|---|---|---|---|---|
| `org.manage` (rename, delete) | ✓ | | | | |
| `members.manage` (invite, change role, remove; admins cannot touch owners) | ✓ | ✓ | | | |
| `credentials.manage` | ✓ | ✓ | | | |
| `keys.manage` (publishable keys, their limits, identity signing keys; M3b) | ✓ | ✓ | | | |
| `limits.manage` (organization limits; M3b) | ✓ | ✓ | | | |
| `webhook_secret.rotate` | ✓ | ✓ | | | |
| `assistant.edit` (draft, tools) | ✓ | ✓ | ✓ | | |
| `knowledge.edit` (collections, documents; M5a) | ✓ | ✓ | ✓ | | |
| `release.development` (publish, roll back) | ✓ | ✓ | ✓ | | |
| `release.production` (publish, promote, roll back) | ✓ | ✓ | | | |
| `playground.use` | ✓ | ✓ | ✓ | | |
| `usage.read` | ✓ | ✓ | ✓ | ✓ | |
| `audit.read` | ✓ | ✓ | | ✓ | |
| `config.read` | ✓ | ✓ | ✓ | ✓ | ✓ |

## Publishing model

- **Publish** builds a snapshot from the draft (persona, model reference, enabled tools, UI), validates it with the `core` schema, stores it as the next version and points the chosen environment at it.
- **Promote** points Production at the version Development is running.
- **Roll back** points an environment at any earlier version.
- Each of these runs in one transaction with its `releases` row and its `audit_events` row.
- The snapshot references the credential by id. It never contains the key. Deleting a credential that a live version uses is refused.
- The console shows "unpublished changes" when the draft differs from what an environment runs.

## Envelope encryption

- `packages/secrets` defines the `KeyProvider` port: `wrap(dataKey)` and `unwrap(wrapped, keyId)`.
- `LocalKeyProvider` uses `AIVOY_MASTER_KEY` as the key-encryption key. Its key id is a short hash of the key.
- Each credential gets a random 32-byte data key. The API key is encrypted with that data key (AES-256-GCM), and the data key is wrapped by the provider.
- Rotation: set the new `AIVOY_MASTER_KEY` and move the old one to `AIVOY_MASTER_KEYS_PREVIOUS`. `aivoy secrets rewrap` then rewraps data keys under the current key and converts legacy v1 rows. Ciphertexts are never re-encrypted, only data keys.
- KMS and Vault providers come later. The port is shaped for them.

## Authentication port

- `AuthProvider` returns the signed-in identity: provider, subject, email and name, plus the Clerk org hint used by the bridge.
- The Clerk adapter is the default.
- A `dev` adapter signs everyone in as one local user so the console runs without a Clerk account. Configuration refuses it when `NODE_ENV=production`, and the middleware never enables it in production builds.
- The active organization is a cookie, validated against memberships on every request. A user with no memberships gets a personal organization.

## Code layout

| Where | What |
|---|---|
| `packages/core` | Roles and `authorize`, assistant snapshot schema and builder, identity types |
| `packages/secrets` | `KeyProvider`, `LocalKeyProvider`, envelope encrypt and decrypt, rewrap |
| `packages/db` | Schema, migration 0005 with backfill, immutability trigger |
| `apps/cloud/lib/services` | Organizations, memberships, invites, environments and releases, credentials, audit. Take `(db, actor)`, testable without Next.js or Clerk |
| `apps/cloud/lib/auth` | `AuthProvider` port wiring, Clerk and dev adapters, `requireSession`, `requirePermission` |
| `apps/cloud/app/(app)/dashboard` | Org switcher, members and invites, publish controls, versions and releases, environment on keys, audit log |
| `apps/cloud/lib/chat` | Chat context reads the environment's active snapshot |
| `apps/cli` | `aivoy secrets rewrap` and a `doctor` check for legacy secrets |

## Tasks

| # | Task | Done when |
|---|---|---|
| 1 | `packages/core`: roles, `authorize`, snapshot schema and builder | Matrix and snapshot tests pass |
| 2 | `packages/secrets`: envelope encryption, local provider, rewrap | Round-trip, wrong-key, rotation and legacy tests pass |
| 3 | Migration 0005 with backfill and trigger, schema and snapshot | A v1-shaped database migrates. Backfilled versions match the old live config. Drift check clean |
| 4 | Services: orgs, memberships, invites, environments, releases, credentials, audit | Integration tests for publish, promote, rollback, invites, role limits and audit rows |
| 5 | Auth port, Clerk adapter with legacy bridge, dev adapter, middleware | Dev adapter refused in production. Bridge tests pass |
| 6 | Console UI | Each page works through the dev adapter in the browser |
| 7 | Chat path reads the active release | Rollback changes the chat config immediately (integration test) |
| 8 | CLI `secrets rewrap`, doctor check | Legacy rows convert. Second run is a no-op |
| 9 | Docs: README, DEPLOY, v2.md where the build differs | Docs match the code |

## As built

Where the code differs from or adds to the plan above:

- **Webhook wire names stay.** The signed webhook body keeps `tenantId` and `tokenId`, the public contract customers verify. They now carry the organization id and the publishable key id. M4 tool connectors define the new payload.
- **Publishing needs a model.** A draft with no provider credential cannot be published, because chat could not answer with it.
- **Publishing an unchanged draft reuses the latest version** instead of storing a duplicate. Publishing to an environment that already runs it returns 409.
- **Promote and roll back check the version still runs.** They refuse a version whose credential was deleted.
- **Blank text is unset.** The snapshot stores an empty greeting, avatar URL or system prompt as null, and migration 0005 does the same for v1 rows, so saving an untouched form is not a change.
- **Credentials are bound to their organization.** The envelope uses `org:<organizationId>` as additional authenticated data, so a sealed key copied to another organization's row fails to decrypt.
- **Members can leave.** Anyone may remove themselves except the last owner. Nobody changes their own role.
- **Accepting an invite never changes an existing member's role.** It is recorded as `invite.accepted_existing_member`.
- **Every release audit row carries the version number**, alongside the version ids.

## Out of scope for M2

- better-auth adapter, SSO and SAML (later milestone, ADR 0004).
- Changing empty-origin semantics on publishable keys (M3 identity work).
- KMS and Vault key providers.
- Encrypting the webhook signing secret (M4 tool connectors replace it).
