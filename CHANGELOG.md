# Changelog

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
