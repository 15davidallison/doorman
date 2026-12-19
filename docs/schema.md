# Table schema (version 1)

One DynamoDB table per app: partition key `pk` (string), sort key `sk` (string), TTL attribute `expires` (epoch
seconds). DynamoDB deletes expired items lazily, so doorman also ignores any item whose `expires` has passed.

| `pk` | `sk` | Attributes | Expires |
|---|---|---|---|
| `PRINCIPAL` | principal ID (UUID) | `kind` (`person`/`device`/`test`), `name`, `phone`? (E.164), `roles` (list), `createdAt`, `createdBy`?, `signedOutAt`?, `keyHash`?, `viaAdmins`? | never |
| `PHONE` | E.164 number | `principalId` | never |
| `SESSION` | SHA-256 of the session ID (base64url) | `principalId`, `createdAt`, `seenAt`, `maxAt`? | idle timeout |
| `KEY` | SHA-256 of a test API key | `principalId`, `createdAt` | never |
| `PAIR` | pairing code (8 characters, no dash) | `tokenHash`, `principalId`? (set on approval) | 10 minutes |
| `RATE` | `<limit key>#<window s>#<window number>` | `n` | end of window |
| `SETTINGS` | `admins` | `phones` (the `admins` list last seen, E.164, sorted) | never |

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

## Changing the schema

Releases keep reading the previous version's items. A change that needs existing items rewritten ships with a
migration and a note in the CHANGELOG.
