# Plan: aivoy's own sign-in

| | |
|---|---|
| Design | [v2.md](./v2.md) §7 (identity and access), [ADR 0004](./adr/0004-console-auth-provider.md) |
| Status | Part 1 built. Agreed with the repo owner on 2026-12-27. Ships with v2 |
| Exit criteria | The console runs without Clerk, and everyone who used Clerk reaches their organizations again |

Clerk needs a domain you own for production sign-in, and its test mode stops at 100 users. Self-hosters need a Clerk account. aivoy already owns organizations, roles, invites and the audit log; Clerk only says who is signed in.

| Part | Scope | Works on its own because |
|---|---|---|
| **1 Sign-in** | `@aivoy/auth`, four tables, sign-in and account pages, limits, alert, password reset command | Off until `AIVOY_AUTH_PROVIDER=aivoy` |
| **2 Moving people** | A command that links an old Clerk user to their new account. An operator approves each link | Nobody moves until it is run |
| **3 Clerk leaves** | Remove Clerk's code, keys and setup steps, after the beta has run on the new sign-in | Parts 1 and 2 replaced it |

## Decisions

| Question | Decision |
|---|---|
| Library | **better-auth**, pinned to an exact version. We do not write password and session code ourselves. |
| Ways in | **GitHub and Google** on the hosted console. **Email and password** where neither is set up, or with `AIVOY_AUTH_PASSWORD=true`. |
| Forgotten passwords | aivoy sends no email. `aivoy users reset-password` prints a new password. |
| Who may sign up | `AIVOY_SIGN_UP=open` (default) or `invite`: an open invite link, or an address in `AIVOY_SIGN_UP_EMAILS` that GitHub or Google has checked. |
| Clerk | Removed in part 3. This replaces ADR 0004's plan to keep it as an adapter. |

## How it works

- **Tables** (migration 0011): `auth_users`, `auth_accounts`, `auth_sessions`, `auth_verifications`. `users` stays the console's user. Its `auth_provider` is `aivoy` and its `auth_subject` an `auth_users.id`, so organizations and roles do not change.
- **Database access:** better-auth's Drizzle adapter needs a newer Drizzle than ours, so it uses its own small `pg` pool (one connection on Vercel).
- **Endpoints:** `/api/auth/*` serves eight listed endpoints and answers 404 for the rest, so an upgrade cannot open new ones.
- **Sessions** last 14 days from signing in. Every request checks the database, so signing out everywhere works at once. The cookie is HttpOnly, SameSite=Lax and, on https, Secure. Its signing key is derived from `AIVOY_MASTER_KEY`; a new master key signs everyone out.
- **Limits** use aivoy's shared buckets: 20 attempts a minute per address (an IPv6 /64 counts as one) and 5 per account.
- **Previews on Vercel** accept their own addresses. GitHub and Google only return to registered ones, so previews use passwords.

## Security choices

| Risk | What we do |
|---|---|
| Someone registers your address first, then you sign in with GitHub | Accounts are never joined by address. The second way in is refused, with a message. |
| A provider account with an address its owner never confirmed | Refused. |
| Another website sends requests as you | The request's origin must be the console. Tested. |
| A return address that leads elsewhere | Only paths on the console. |
| Guessing passwords | Both limits above, 12 characters minimum, scrypt hashes. |
| A leaked database | Provider tokens, visitor addresses and browsers are not stored. Session cookies cannot be made without the master key. |
| A flaw in better-auth | An exact version, few endpoints, no plugins. GitHub's Dependabot alerts must be on for this repository to say when a fix is out. |

**Known limits.** Someone who knows your address can use up its five attempts a minute and slow down your password sign-in. With passwords, addresses are not checked, so sign-up tells whether an address is taken, and a member list can show an address its owner never confirmed.

## Retention and rollback

The runtime's maintenance pass deletes expired sessions and unfinished sign-ins. Accounts stay until deleted. To go back, set `AIVOY_AUTH_PROVIDER` to its old value. The tables can stay or be dropped; the migration lists the order.
