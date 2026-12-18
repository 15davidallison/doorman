# Table schema (version 1)

One DynamoDB table per app: partition key `pk` (string), sort key `sk` (string), TTL attribute `expires` (epoch
seconds). DynamoDB deletes expired items lazily, so doorman also ignores any item whose `expires` has passed.

| `pk` | `sk` | Attributes | Expires |
|---|---|---|---|
| `PRINCIPAL` | principal ID (UUID) | `kind` (`person`/`device`/`test`), `name`, `phone`? (E.164), `roles` (list), `createdAt`, `createdBy`?, `signedOutAt`?, `keyHash`? | never |
| `PHONE` | E.164 number | `principalId` | never |
| `SESSION` | SHA-256 of the session ID (base64url) | `principalId`, `createdAt`, `seenAt`, `maxAt`? | idle timeout |
| `KEY` | SHA-256 of a test API key | `principalId`, `createdAt` | never |
| `PAIR` | pairing code (8 characters, no dash) | `tokenHash`, `principalId`? (set on approval) | 10 minutes |
| `RATE` | `<limit key>#<window s>#<window number>` | `n` | end of window |

Times other than `expires` are epoch milliseconds.

- A session is valid while its item is live, `maxAt` hasn't passed, its principal exists, and it was created after
  the principal's `signedOutAt`.
- `PHONE` items make a number unique within an app (conditional put).
- The `admin` role is never stored: it comes from configuration, so `roles` lists only the app's own roles.

## Changing the schema

Releases keep reading the previous version's items. A change that needs existing items rewritten ships with a
migration and a note in the CHANGELOG.
