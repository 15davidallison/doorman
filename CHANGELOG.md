# Changelog

## v0.3.3 (2026-12-22)

**Timed real sign-in for test stages.** A stage that signs in with a fixed code can use real codes for a while, and
goes back by itself.

- New option `testCodes`: the fixed-code provider, given next to a real one in `codes`. It's used except until
  `realSignInUntil` (epoch milliseconds) on the table's `SETTINGS`/`signin` item, which your deployment tooling writes.
  A change applies within 10 seconds. See the README, "Timed real sign-in".
- While real sign-in is on, the fixed code is refused, and texts are limited and recorded as consent as usual. Test API
  keys keep working.
- If the setting can't be read, sign-in fails instead of accepting the fixed code.
- Without `testCodes` nothing changes. Table schema version 6 adds the item and rewrites nothing.

## v0.3.2 (2026-12-22)

**Pairing has its own permission.** Pairing a device needed `doorman.team`, which also manages people. An app can now
give `doorman.pair` to any role.

- `doorman.pair` allows approving a pairing code, and nothing else on the team. As before, a device gets only roles
  its pairer could grant. Seeing, renaming and removing devices still needs `doorman.team`.
- `doorman.team` includes `doorman.pair`, so existing roles work as before. `me()` and `principal.permissions` now list
  `doorman.pair` for anyone with `doorman.team`.
- Someone without `doorman.team` can't give a device a role that includes `doorman.pair`.
- Devices in the team list have `pairedBy`, the ID of whoever paired them. Removing a member can remove the devices
  they paired too: `removeMember(actor, id, { devices: true })`, `DELETE /team/:id?devices=true` or
  `client.team.remove(id, { devices: true })`. Without it those devices stay, as before: update your team screen to
  offer it.
- An approved device that never collects its session is gone when its code expires, and its approver can reuse the name
  at once. It used to stay on the team, holding the name.
- `replace: true` when approving removes the device that has the name, if you paired it or have `doorman.team`.
- With managed roles, `doorman.pair` is in the catalog, and its holders can list the roles (`GET /roles`) to offer them.
- New export: `PAIR_PERMISSION`. Table schema version 5 rewrites nothing (`docs/schema.md`).

## v0.3.1 (2026-12-21)

People can change their own name, and names are now unique, so it's clear who did what. Table schema version 4 adds
items and rewrites nothing (`docs/schema.md`).

- **Breaking:** names are unique among people, devices and test principals, ignoring case and extra spaces. Adding,
  pairing or renaming with a taken name fails with `conflict` (HTTP 409). `createTestPrincipal` does too, so test
  runs against a table that persists must remove their principals or vary the names.
- **Breaking:** names are printable ASCII, 1 to 60 characters. Accented letters, other alphabets and emoji are refused
  with `invalid`.
- Names already saved stay as they are until changed, including duplicates and names that aren't ASCII. Changing only
  someone's roles still works.
- **Your own name.** People can change their own name, admins included: `updateProfile(actor, { name })`, the
  `PATCH /me` route (same-origin, signed in) and `client.updateMe({ name })`, which returns the signed-in principal
  as `me()` does. Test principals and devices are refused. As before, nobody can change their own roles.
- A configured admin's first sign-in creates "Admin", or "Admin 2" and so on when that's taken.
- Name changes are logged with the old and new name (`fromName` and `name`): in the new event `profile.changed` for
  your own, and in `team.changed` for someone else's.
- Adding and removing are logged with the `name` too: in `team.added`, `team.device_paired`, `team.test_created` and
  `team.removed`, and in two new events for configured admins, `team.admin_added` (their first sign-in) and
  `team.admin_removed` (their number left `admins`).
- If saving a new member's phone or identity fails, the member is removed again, so adding them can be retried.

## v0.3.0 (2026-12-20)

**Consent records.** Twilio's Verify policy asks senders to get consent before texting a code, and to keep evidence
of each consent event; Twilio doesn't keep it. doorman now records it in the app's table. Table schema version 3 adds
items and rewrites nothing (`docs/schema.md`).

- **Breaking:** a real code provider (`twilioVerify`, or any `kind: "real"`) needs `consent: { version, notice,
  termsUrl }`, the notice the screen where codes are requested shows next to the phone field. With it, `startSignIn`
  and `POST /start` refuse a request that doesn't name the current version with `consent_required` (HTTP 409), before
  looking at the number. Send it from the browser with `client.start(phone, { consentVersion })` or
  `useSignIn(client, onSignedIn, { consentVersion })`. Change the version whenever the notice or the terms change.
- Before each real text, an `opt_in` record: time, number, the notice shown (its exact wording is stored once per
  version), the client address, User-Agent, page (origin and path), and the principal. If it can't be written,
  nothing is sent. `twilioVerify` returns the Verification SID, which is added to the record, so it can be matched
  with Twilio's own logs. Strangers' numbers and the fixed-code provider record nothing.
- When the provider refuses a send because the recipient has unsubscribed (Twilio error 21610), an `opt_out`
  record, and `CodeProviderError` has a new reason, `opted_out`.
- Records never expire. The README's "Consent records" shows how to read them for a number.
- `startSignIn(phone, ip, context?)` takes the consent version, User-Agent and page; `doormanHono` fills in the last
  two from the request. A `CodeProvider`'s `send` may return `{ ref }`; providers that return nothing still work.
- New log events: `signin.consent_recorded`, `signin.opted_out`.
- doorman makes the same DynamoDB calls as before (`GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`).

## v0.2.0 (2026-12-20)

Two opt-in features. Apps that use neither keep working unchanged; table schema version 2 adds items and rewrites
nothing (`docs/schema.md`).

- **Managed roles.** Pass a permission catalog (`permissions: { "menu.edit": "Change the menu", … }`) and people can
  create roles at run time, stored in the table. The `roles` in code stay authoritative: listed as `source: "code"`,
  never changed or deleted at run time, changed by a deploy. New permissions: `doorman.roles.view` (see roles and
  the catalog) and `doorman.roles.edit` (create, change and delete run-time roles with any catalog permission; a
  delegation of trust, like an admin's). `listRoles`, `createRole`, `updateRole`, `deleteRole`; routes under `/roles`;
  `client.roles`; React `useRoles`. A role may hold only catalog permissions or `"*"`, and a role anyone holds can't be
  deleted. Team grants still need every permission in the role granted. Changes apply on each holder's next request. Taking a permission out of the catalog revokes it
  everywhere. `admin` stays built in.
- **Linked identities.** A person may sign in by phone, by an external identity such as `github:<numeric user id>`, or
  both, always as the same principal. `signInWith(provider, subject)` starts a session for an identity your app has
  already verified (for example in an OAuth callback), and `startSession(c, session)` from `doormanHono` sets the
  cookie. Unknown identities are refused and create nothing. `addPerson` takes a phone, identities, or both. An
  existing member links identities only to themselves (`linkIdentity`, after your app verifies one), so a manager
  can never attach an identity to someone else's account. `removeIdentity` (`DELETE /team/:id/identities/:identity`)
  unlinks one, from yourself or a member you can change, but never someone's only way in, and signs the person out
  everywhere, so a session the identity started can't outlive it. Changes to a member's
  identities are conditional writes, so concurrent changes can't lose one or remove the last way in.
- Team and role change events record what changed: `team.changed` and `role.changed` carry the previous roles or
  permissions (`from`), and `role.deleted` what the role held. The README lists the audit events.
- A new role can't take a name that members still hold, so it can't hand them permissions nobody granted.
- `TeamMember` now has `identities` (always a list), and `Principal` has `identities` when there are any.
- Role names are matched as the object's own keys, so a role named like an `Object` property (`constructor`) can't
  match by accident.
- doorman makes the same DynamoDB calls as before (`GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`).

## v0.1.1 (2026-12-18)

Packaging only; no API changes.

- Published to npm as `@opinionatedsoftware/doorman`, with provenance. Install with
  `npm i --save-exact @opinionatedsoftware/doorman` and import from `@opinionatedsoftware/doorman` (and `/hono`,
  `/dynamo`, `/client`, `/react`).
- Ships compiled JavaScript and type declarations, so it loads in plain Node (tests, `node --watch`) as well as in
  bundlers. `allowImportingTsExtensions` is no longer needed in your `tsconfig.json`.
- The `github:` install of v0.1.0 is replaced by the npm package.

## v0.1.0 (2026-12-18)

First release.

- Phone sign-in with Twilio Verify, and a fixed-code provider for local development (only with `testSignIn`).
- Principals (people, devices, test runners) with app-defined roles and permissions; a built-in `admin` from
  configuration.
- Sessions: hashed random IDs in an HttpOnly cookie, a sliding idle timeout and an optional absolute limit; roles read
  on every request; sign out everywhere.
- Team management API, with a rule that you can only grant what you hold.
- Device pairing by short code.
- Test principals with API keys (only with `testSignIn`).
- Rate limits, daily text ceilings, and sign-in answers that are the same for every number.
- Hono routes and middleware (with `cloudFrontViewerIp`), a DynamoDB store, a browser client and React hooks.
- Table schema version 1 (`docs/schema.md`).
- `cloudFrontViewerIp` requires an origin secret (32+ characters) or `reachableOnlyThroughCloudFront: true`, and keys
  IPv6 addresses by /64.
- `Store.update` and `Store.delete` take an optional condition, checked atomically; `delete` returns the deleted item.
