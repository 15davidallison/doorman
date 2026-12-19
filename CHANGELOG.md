# Changelog

## v0.1.0 (unreleased)

First release.

- Phone sign-in with Twilio Verify, and a fixed-code provider for non-production stages (refused on production).
- Principals (people, devices, test runners) with app-defined roles and permissions; a built-in `admin` from
  configuration.
- Sessions: hashed random IDs in an HttpOnly cookie, a sliding idle timeout and an optional absolute limit; roles read
  on every request; sign out everywhere.
- Team management API, with a rule that you can only grant what you hold.
- Device pairing by short code.
- Test principals with API keys, refused on production.
- Rate limits, a daily text cap and minimum sign-in response times.
- Hono routes and middleware, a DynamoDB store, a browser client and React hooks.
- Table schema version 1 (`docs/schema.md`).
- `Store.update` and `Store.delete` take an optional condition, checked atomically; `delete` returns the deleted item.
