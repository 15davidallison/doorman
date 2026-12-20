# Changelog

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
