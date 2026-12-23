# Table schema (version 6)

One DynamoDB table per app: partition key `pk` (string), sort key `sk` (string), TTL attribute `expires` (epoch
seconds). DynamoDB deletes expired items lazily, so doorman also ignores any item whose `expires` has passed.

| `pk` | `sk` | Attributes | Expires |
|---|---|---|---|
| `PRINCIPAL` | principal ID (UUID) | `kind` (`person`/`device`/`test`), `name`, `phone`? (E.164), `identities`? (list of `<provider>:<subject>`), `identitiesRev`? (random, changes with every write of `identities`), `roles` (list), `createdAt`, `createdBy`?, `signedOutAt`?, `keyHash`?, `viaAdmins`? | never; a device with its pairing code until it collects its session |
| `PHONE` | E.164 number | `principalId` | never |
| `IDENTITY` | `<provider>:<subject>`, e.g. `github:12345` | `principalId` | never |
| `NAME` | a name being saved, in lower case | `lock` (random) | 1 minute, or when saved |
| `ROLE` | role name | `permissions` (list), `rev` (random, changes on every write), `createdAt`, `createdBy`?, `updatedAt`?, `updatedBy`? | never |
| `SESSION` | SHA-256 of the session ID (base64url) | `principalId`, `createdAt`, `seenAt`, `maxAt`? | idle timeout |
| `KEY` | SHA-256 of a test API key | `principalId`, `createdAt` | never |
| `PAIR` | pairing code (8 characters, no dash) | `tokenHash`, `principalId`? (set on approval) | 10 minutes |
| `RATE` | `<limit key>#<window s>#<window number>` | `n` | end of window |
| `SETTINGS` | `admins` | `phones` (the `admins` list last seen, E.164, sorted) | never |
| `SETTINGS` | `signin` | `realSignInUntil`? (number): with `testCodes`, codes are real until then. Written by your own tooling, never by doorman, which ignores other attributes | never |
| `CONSENT#<E.164>` | `<ISO 8601 time>#<random>` | `type` (`opt_in`/`opt_out`), `at`, `channel` (`sms`), `method`, `principalId`?; opt-in: `notice`, `version`, `ip`, `userAgent`?, `page`?, `providerRef`?; opt-out: `detail` | never |
| `CONSENT_NOTICE` | `<version>#<hash>` | `version`, `notice` (exact wording), `termsUrl`, `createdAt` | never |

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
  conditional delete), so one code yields one device and one session. An approved device's `PRINCIPAL` has the code's
  `expires` until the device collects its session, which removes the attribute. `createdBy` is who paired it.
- `NAME` items make names unique within an app. One is held (conditional put) only while a name is checked against
  every `PRINCIPAL` and saved, so two saves of the same name can't both pass the check. Once saved, the principal's
  own `name` is what holds it.
- The `admin` role is never stored: it comes from configuration, so `roles` lists only the app's own roles.
- `IDENTITY` items work like `PHONE` items: unique per app, written after the principal and deleted before it. The
  `IDENTITY` items decide who signs in; the principal's `identities` list is for display, clean-up and the "only way
  in" check. Writes of the list are conditional on `identitiesRev`. Linking writes the `IDENTITY` item before the
  list and unlinking writes the list before deleting the item, so the list never names an identity that doesn't sign
  the person in. When a link and an unlink of the same identity overlap, each re-checks after its last write (the link
  reads the item, the unlink reads the list); whichever sees a listed identity without its item writes the item again,
  or takes it off the list if another principal holds it. A person may have a phone, identities, or both (never neither); devices and test principals have no
  identities.
- `ROLE` items exist only with managed roles (a permissions catalog), and only for roles created at run time: the
  app's roles in code are never stored, and a `ROLE` item with a code role's name is ignored. Role edits and deletes
  are conditional on `rev`. A role's permissions that the
  catalog no longer lists are ignored when read. A principal's role that has no `ROLE` item grants nothing.

- `CONSENT#` items are consent evidence, one per event, never changed except to add `providerRef` after the send.
  An `opt_in` is written before every real text (`method: "sign_in_form"`), only for numbers on the team and only
  with a real code provider; if the write fails, nothing is sent. `notice` is the `CONSENT_NOTICE` key of what the
  screen showed. `ip` is the rate-limit key of the request (an IPv4 address, or an IPv6 /64 network); `userAgent` and
  `page` (origin and path only) are what the browser sent. `principalId` is absent for a configured admin's first
  request, before their principal exists. `providerRef` is the provider's ID for the send (a Twilio Verification
  SID). An `opt_out` (`method: "provider_refused"`) is written when the provider refuses a send because the recipient
  has unsubscribed (Twilio 21610); `detail` is the provider's error.
- A `CONSENT_NOTICE` key ends in a hash of the wording and terms URL, so a notice reworded under an unchanged version
  gets an item of its own and earlier records keep pointing at what they were shown.

## Version history

- **6** (v0.3.3): adds `SETTINGS`/`signin`. Nothing is rewritten. Earlier releases ignore the item, so a rollback keeps
  working (sign-in then uses the provider in `codes`, whatever the item says).
- **5** (v0.3.2): a device's `PRINCIPAL` has `expires` between approval and collection. Nothing is rewritten: devices
  already in the table have no `expires` and stay. Earlier releases don't remove it, so after a rollback (or while a
  deploy is under way) a device approved by v0.3.2 but collected through an earlier release is signed out when its
  code expires, and has to be paired again.
- **4** (v0.3.1): adds `NAME`. Nothing is rewritten: names saved by earlier releases stay as they are, even if two are
  the same or they aren't ASCII, until someone changes them. Earlier releases ignore the new items, so a rollback
  keeps working (it then doesn't check that names are unique).
- **3** (v0.3.0): adds `CONSENT#<E.164>` and `CONSENT_NOTICE`. Nothing is rewritten, and nothing earlier releases
  read changes, so a rollback keeps working (it then records no consent).
- **2** (v0.2.0): adds `IDENTITY`, `ROLE`, `PRINCIPAL.identities` and `PRINCIPAL.identitiesRev`; `PRINCIPAL.phone` becomes
  optional for people. Nothing is rewritten. v0.1 releases read a version 2 table, ignoring the new items, so a
  rollback keeps working (run-time roles then grant nothing; identity-only people can't sign in).
- **1** (v0.1.0): first version.

## Changing the schema

Releases keep reading the previous version's items. A change that needs existing items rewritten ships with a
migration and a note in the CHANGELOG.
