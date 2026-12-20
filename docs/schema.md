# Table schema (version 2)

One DynamoDB table per app: partition key `pk` (string), sort key `sk` (string), TTL attribute `expires` (epoch
seconds). DynamoDB deletes expired items lazily, so doorman also ignores any item whose `expires` has passed.

| `pk` | `sk` | Attributes | Expires |
|---|---|---|---|
| `PRINCIPAL` | principal ID (UUID) | `kind` (`person`/`device`/`test`), `name`, `phone`? (E.164), `identities`? (list of `<provider>:<subject>`), `roles` (list), `createdAt`, `createdBy`?, `signedOutAt`?, `keyHash`?, `viaAdmins`? | never |
| `PHONE` | E.164 number | `principalId` | never |
| `IDENTITY` | `<provider>:<subject>`, e.g. `github:12345` | `principalId` | never |
| `ROLE` | role name | `permissions` (list), `rev` (random, changes on every write), `createdAt`, `createdBy`?, `updatedAt`?, `updatedBy`? | never |
| `SESSION` | SHA-256 of the session ID (base64url) | `principalId`, `createdAt`, `seenAt`, `maxAt`? | idle timeout |
| `KEY` | SHA-256 of a test API key | `principalId`, `createdAt` | never |
| `PAIR` | pairing code (8 characters, no dash) | `tokenHash`, `principalId`? (set on approval) | 10 minutes |
| `RATE` | `<limit key>#<window s>#<window number>` | `n` | end of window |
| `SETTINGS` | `admins` | `phones` (the `admins` list last seen, E.164, sorted) | never |
| `SETTINGS` | `roles` | `seeded` (names of seed roles already written, sorted) | never |

Times other than `expires` are epoch milliseconds.

- A session is valid while its item is live, `maxAt` hasn't passed, its principal exists, and it was created after
  the principal's `signedOutAt`.
- `PHONE` items make a number unique within an app (conditional put). A principal is saved before its `PHONE` link
  and the link is deleted before the principal, so a failure between the two writes never leaves a link to nothing.
  A link whose principal is gone (or is a revoked admin) is treated as absent and replaced.
- `viaAdmins` marks a principal created by a configured admin's first sign-in. It's ignored, as if absent, while its
  number isn't in `admins`. Once per process, doorman compares `admins` with `SETTINGS`/`admins` and sets
  `signedOutAt` on every removed admin's principal, so their earlier sessions stay ended if the number returns.
- Pairing approval and collection are conditional writes (`principalId` must be absent to approve; collecting is a
  conditional delete), so one code yields one device and one session.
- The `admin` role is never stored: it comes from configuration, so `roles` lists only the app's own roles.
- `IDENTITY` items work like `PHONE` items: unique per app, written after the principal and deleted before it. The
  principal's `identities` list is for display and clean-up; the `IDENTITY` items decide who signs in. A person may
  have a phone, identities, or both (never neither); devices and test principals have no identities.
- `ROLE` and `SETTINGS`/`roles` exist only with managed roles (a permissions catalog). Once per process, doorman
  writes each seed role from code that isn't in `seeded` (`ROLE` put only if absent) and then records it, so a seed
  someone deleted isn't written again. Role edits and deletes are conditional on `rev`. A role's permissions that the
  catalog no longer lists are ignored when read. A principal's role that has no `ROLE` item grants nothing.

## Version history

- **2** (v0.2.0): adds `IDENTITY`, `ROLE`, `SETTINGS`/`roles` and `PRINCIPAL.identities`; `PRINCIPAL.phone` becomes
  optional for people. Nothing is rewritten. v0.1 releases read a version 2 table, ignoring the new items, so a
  rollback keeps working (managed roles then fall back to the roles in code; identity-only people can't sign in).
- **1** (v0.1.0): first version.

## Changing the schema

Releases keep reading the previous version's items. A change that needs existing items rewritten ships with a
migration and a note in the CHANGELOG.
