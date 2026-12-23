# doorman

Phone sign-in, roles and team management for web apps on AWS, deployed **inside each app** rather than run as a
shared service.

- **Sign in with a texted code.** [Twilio Verify](https://www.twilio.com/docs/verify/api) makes, sends and checks
  the codes; doorman never sees a real one. Only people on the team get a text. Every other number gets the same
  answer and no text, so a stranger costs nothing and the answer doesn't reveal who's on the team.
- **Roles you define, checked on every request.** An app declares its roles and what each may do. Removing someone or
  changing their role takes effect on their next request. Optionally, roles can be **managed at run time** from your
  own settings screen, within a permission catalog you declare.
- **Other ways in, same person.** Link an identity your app already verifies, such as a GitHub account, so someone
  can sign in by phone or by GitHub and get the same access either way.
- **Team management in your own screens.** Owners add, edit and remove people, pair devices and sign people out
  everywhere through a small API. doorman draws no UI: you get React hooks and build the screens to match your app.
- **Devices.** A shared tablet pairs from a signed-in manager's phone and stays signed in while it's in use.
- **Test principals.** Revocable API keys for test runners, available only when you turn test sign-in on.
- **Your data stays in your app.** One DynamoDB table per app, in the app's own AWS account. There's no central
  server, so one app's outage or departure doesn't affect another.

doorman is written for [SST](https://sst.dev) v4 apps with a [Hono](https://hono.dev) API. It's published to npm as
`@opinionatedsoftware/doorman` (compiled JavaScript with type declarations), from GitHub Actions with provenance; see
[CHANGELOG.md](CHANGELOG.md).

## Install

```
npm i --save-exact @opinionatedsoftware/doorman
```

Install the peer dependencies for the entry points you use: `hono` for `…/hono`,
`@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb` for `…/dynamo`, `react` for `…/react`.

| Entry point | What it holds |
|---|---|
| `@opinionatedsoftware/doorman` | `createDoorman`, code providers, phone parsing, `MemoryStore` |
| `@opinionatedsoftware/doorman/hono` | The routes to mount, plus `authenticate`, `requirePermission`, `sameOrigin` middleware |
| `@opinionatedsoftware/doorman/dynamo` | `DynamoStore` and `doormanTable` (the table's shape for SST) |
| `@opinionatedsoftware/doorman/client` | Browser fetch wrappers |
| `@opinionatedsoftware/doorman/react` | `useDoorman`, `useSignIn`, `useTeam`, `useRoles` |

## Quickstart

**1. The table and secrets** (`sst.config.ts`):

```ts
const { doormanTable } = await import("@opinionatedsoftware/doorman/dynamo");

const auth = new sst.aws.Dynamo("Doorman", {
  ...doormanTable,
  transform: { table: { pointInTimeRecovery: { enabled: true } } },
});
const twilioKeySid = new sst.Secret("TwilioApiKeySid");
const twilioKeySecret = new sst.Secret("TwilioApiKeySecret");
const twilioService = new sst.Secret("TwilioVerifyServiceSid");
const admins = new sst.Secret("DoormanAdmins"); // comma-separated phone numbers
const originSecret = new sst.Secret("OriginVerify"); // random, 32+ characters; your CloudFront distribution sends it

new sst.aws.Function("Api", {
  handler: "api/lambda.handler",
  link: [auth, twilioKeySid, twilioKeySecret, twilioService, admins, originSecret],
});
```

Serve the API through CloudFront, and have the distribution add the `OriginVerify` value as a custom origin header
(here `x-origin-verify`). Set the secrets per stage with `sst secret set <Name> --stage <stage>`.

**2. The API** (Hono):

```ts
import { Hono } from "hono";
import { Resource } from "sst";
import { createDoorman, twilioVerify } from "@opinionatedsoftware/doorman";
import { CONSENT } from "../shared/consent"; // the same notice the sign-in screen shows (below)
import { DynamoStore } from "@opinionatedsoftware/doorman/dynamo";
import { cloudFrontViewerIp, type DoormanEnv, doormanHono } from "@opinionatedsoftware/doorman/hono";

const doorman = createDoorman({
  store: new DynamoStore(Resource.Doorman.name),
  codes: twilioVerify({
    apiKeySid: Resource.TwilioApiKeySid.value,
    apiKeySecret: Resource.TwilioApiKeySecret.value,
    serviceSid: Resource.TwilioVerifyServiceSid.value,
  }),
  consent: CONSENT,
  roles: {
    owner: ["doorman.team", "menu.edit", "orders.refund"],
    staff: ["menu.edit"],
    tablet: ["orders.view"],
  },
  admins: (Resource.DoormanAdmins.value ?? "").split(",").filter(Boolean),
});

const auth = doormanHono(doorman, {
  origin: "https://app.example.com",
  ip: cloudFrontViewerIp({ originSecret: { header: "x-origin-verify", value: Resource.OriginVerify.value } }),
});

const app = new Hono<DoormanEnv>();
app.route("/api/auth", auth.routes);
app.use("/api/*", auth.authenticate, auth.sameOrigin);
app.post("/api/menu", auth.requirePermission("menu.edit"), async (c) => {
  // c.get("principal") is the signed-in principal, with current roles and permissions
  return c.json({ ok: true });
});
```

**3. The consent notice**, shared by the API and the screens (`shared/consent.ts`):

```ts
export const CONSENT = {
  version: "2030-01-01", // change it whenever the wording or the terms page changes
  notice: "Message and data rates may apply. Terms and Privacy Policy",
  termsUrl: "/terms",
};
```

**4. The screens** (React):

```tsx
import { doormanClient } from "@opinionatedsoftware/doorman/client";
import { useDoorman, useSignIn } from "@opinionatedsoftware/doorman/react";

const client = doormanClient("/api/auth");

function App() {
  const { principal, setPrincipal, can } = useDoorman(client);
  if (principal === undefined) return null;
  if (!principal) return <SignIn onSignedIn={setPrincipal} />;
  return <Menu editable={can("menu.edit")} />;
}

function SignIn({ onSignedIn }) {
  const s = useSignIn(client, onSignedIn, { consentVersion: CONSENT.version });
  // Render a phone form that calls s.start(phone) on submit, showing CONSENT.notice with a link to CONSENT.termsUrl
  // next to the button, then a code form that calls s.check(code) on submit.
  // s.error is "invalid_phone", "invalid_code", "rate_limited", "unavailable", "consent_required", "bad_request" or
  // "network". "consent_required" means the page is older than the API: reload it.
}
```

`useTeam(client)` gives an owner's team screen its list and the add, update, remove, sign-out-everywhere,
link/unlink-identity and approve-pairing calls. `useRoles(client)` does the same for a roles screen (managed roles).

When someone changes their own name, pass the result to `setPrincipal` so the screen shows it:
`setPrincipal(await client.updateMe({ name }))`.

## Roles and permissions

- An app's roles map role names to permission strings. `"*"` means every permission.
- **`admin` is built in** and grants everything. It can't be granted through the API: admins are the phone numbers
  in the `admins` option. Removing a number from configuration revokes it completely: its sessions end, it can't
  sign in, and the number can be added again as an ordinary member.
- **`doorman.team`** lets someone see the team, add and change people, and pair, rename and remove devices.
- **`doorman.pair`** lets someone pair devices and nothing else, so an app can give pairing to any role, e.g.
  `staff: ["doorman.pair", "orders.view"]`. `doorman.team` includes it. A device gets only roles its pairer could grant,
  and only someone with `doorman.team` can give a device a role that itself includes `doorman.pair`.
- **You can grant only what you hold.** A role can be granted only by someone who has every permission in it. Nobody
  can change their own roles or remove themselves, and nobody can change or remove someone else who is an admin or
  has permissions they don't have.
- **Your own name is yours.** Every person, admins included, can change their own name:
  `updateProfile(principal, { name })`, `PATCH /me` or `client.updateMe({ name })`. An admin starts as "Admin"
  ("Admin 2" if that's taken). Test principals and devices keep the name they were given.
- **Names are unique,** so it's clear who did what. No two people, devices or test principals share one, ignoring
  case and extra spaces: a taken name is refused with `conflict` (HTTP 409). Names are 1 to 60 printable ASCII
  characters, so accented letters and emoji are refused (`invalid`, 400). A removed member's name can be used again;
  a removed admin's stays taken, in case their number returns to `admins`.

## Checking permissions

With `doorman` and `auth` from the quickstart, and a role that holds the permission:

```ts
const doorman = createDoorman({
  // ...
  roles: {
    viewer: ["api.read"],
    editor: ["api.read", "api.write"],
  },
});

app.use("/api/*", auth.authenticate); // once: sets c.get("principal"), or null when signed out

// The whole route needs the permission:
app.get("/api/report", auth.requirePermission("api.read"), (c) => {
  const principal = c.get("principal"); // signed in and holds api.read
  return c.json({ rows: [], viewer: principal?.name });
});

// Part of a response depends on a permission:
app.get("/api/summary", (c) => {
  const summary: { total: number; cost?: number } = { total: 3 };
  if (doorman.can(c.get("principal"), "cost.view")) summary.cost = 12.5;
  return c.json(summary);
});
```

- Signed out: `401 {"error":"signed_out"}`. Signed in without the permission: `403 {"error":"forbidden"}`.
- `can()` takes the principal or null, so a signed-out request simply lacks every permission.
- Roles are read on every request, so a role change applies to the person's next call.
- In React, `can("api.read")` from `useDoorman` decides what to show. It's a convenience: the server check is the one
  that counts.
- In tests, give a test principal the role and send its key (see "Local development and tests"):
  `await doorman.createTestPrincipal({ name: "Report runner", roles: ["viewer"] })`, then
  `Authorization: Bearer <key>`. `test/readme-permissions.test.ts` runs this example.

## Managed roles

By default an app's roles are fixed in code. To let people edit them from a settings screen instead, pass a
**permission catalog**: every permission the app checks, with a description for the screen.

```ts
const doorman = createDoorman({
  // ...
  permissions: {
    "menu.edit": "Change the menu",
    "orders.view": "See orders",
    "orders.refund": "Refund an order",
  },
  roles: {
    // Code roles: listed with the rest, but changed only here, by a deploy.
    owner: ["doorman.team", "doorman.roles.view", "menu.edit", "orders.view", "orders.refund"],
    staff: ["menu.edit", "orders.view"],
  },
});
```

- **The roles in code stay authoritative.** They're listed as `source: "code"`, can't be changed or deleted at run time,
  and their names can't be reused. A deploy changes them. Roles people create at run time are `source: "table"` and live
  in the table. If a later deploy adds a code role with the same name as a table role, the code role wins.
- A role may hold only catalog permissions, or `"*"`. `doorman.team`, `doorman.pair`, `doorman.roles.view` and
  `doorman.roles.edit` are always in the catalog. **Taking a permission out of the catalog revokes it** from every role.
- **Two permissions govern roles:**
  - **`doorman.roles.view`**: see the roles, their member counts and the catalog (`GET /roles`). `doorman.team`
    and `doorman.pair` may list them too, so team and pairing screens can offer roles to grant.
  - **`doorman.roles.edit`**: create, change and delete run-time roles (`POST /roles`, `PATCH /roles/:name`,
    `DELETE /roles/:name`) with **any** catalog permission, whatever the editor holds. It's a delegation of trust,
    like an admin's: an editor can widen a role they hold, or narrow a role held by someone senior to them. Give it
    only to people you'd trust as an admin.
- **Team grants stay bounded.** Granting a role to someone through the team API still needs every permission in the
  role, and nobody can change people who outrank them. A grant is checked against the role as it is then; holders get
  whatever the role holds later, which only role editors can change.
- A change to a role applies on each holder's next request. A role that anyone holds can't be deleted, and a new role
  can't take a name that anyone still holds (for example from a role since removed from code): change their roles
  first, so nobody picks up permissions that weren't granted to them.
- Edits are conditional: if someone else changed a role after you loaded it, yours is refused with `409` (reload and
  try again).
- `admin` stays built in and can't be created, changed or granted.
- Each request reads the roles with one extra query on the table.

Without a catalog nothing changes, and the `/roles` routes answer `404`.

## Linked identities (sign in with GitHub, or anything else you verify)

A person can have a phone number, linked identities, or both. An identity is `<provider>:<subject>`, e.g.
`github:12345`. Use an ID that never changes (GitHub's numeric user ID), never a login or email that can be renamed.

doorman doesn't talk to GitHub. Your app runs the OAuth flow, and once it knows the user's ID:

```ts
app.get("/api/github/callback", async (c) => {
  const githubUserId = await verifyWithGitHub(c); // your OAuth code exchange
  const r = await doorman.signInWith("github", String(githubUserId));
  if (!r.ok) return c.redirect("/sign-in?failed=1"); // say no more than for a wrong code
  auth.startSession(c, r.session); // the same session cookie as a phone sign-in
  return c.redirect("/");
});
```

- An identity nobody on the team has is refused (`unknown_identity`) and creates nothing.
- **Add people** with a phone, identities, or both: `POST /team` with `{ "identities": ["github:12345"], "name": …,
  "roles": […] }`.
- **Existing members link their own** identities, never a manager for them: a manager who could attach an identity
  they control to someone else's account could sign in as that person. Call `doorman.linkIdentity(principal,
  "github", id)` from a route where the signed-in person has just verified that identity, e.g. an OAuth callback
  started from a "Link GitHub" button. Carry that intent in the OAuth `state`, so a sign-in on a device where someone
  else is still signed in never links to their account.
- **Unlinking:** anyone may unlink their own identities, and a manager may unlink them from a member they can change
  (`DELETE /team/:id/identities/:identity`). Someone's only way in (no phone, one identity) can't be unlinked: remove
  the member instead. **Unlinking signs the person out everywhere**, so a session started through a compromised
  account ends at once; they sign in again with what's left.
- An identity on a configured admin works only while their number is in `admins`.
- Devices and test principals can't have identities.

## Sessions

| | Signed out after | Notes |
|---|---|---|
| People | 30 days without use, or 1 year after signing in | Each use restarts the 30 days |
| Devices | 30 days without use | No yearly limit: a tablet used weekly stays signed in |

Both are configurable (`sessions` option). Sessions are random IDs in an `HttpOnly`, `Secure`, `SameSite=Lax`,
`__Host-` cookie; only a hash is stored. Every request reads the principal's current roles. Removing a member, or
**sign out everywhere**, ends their sessions immediately.

## Device pairing

1. The device calls `POST /pair` and shows the code (e.g. `K7RM-2QXD`, valid 10 minutes). A private token goes into
   an `HttpOnly` cookie on the device.
2. A signed-in member with `doorman.pair` (or `doorman.team`) enters the code and picks the device's name and roles
   (`POST /pair/:code/approve`). A screen for people without `doorman.team` calls `client.pair.approve` directly:
   `useTeam` loads the team list, which they can't see.
3. The device polls `GET /pair/:code`. Once approved, it gets its own session. The code works once, and only with
   the device's token.

**A device outlives whoever paired it.** It's a member of its own, so removing a person doesn't sign out devices they
paired. Each device in the team list has `pairedBy`, the ID of whoever paired it. When someone leaves, show their
devices and offer to remove those too: `client.team.remove(id, { devices: true })` (`DELETE /team/:id?devices=true`)
also removes every device they paired, and any those devices paired.

**Pairing a device again.** An approval the device never collects disappears when its code expires, and whoever
approved it can approve a new code under the same name straight away. To pair a device again after it has been signed
in (say it was reset), send `replace: true` with the approval: the old device with that name is removed. Without it, a
taken name is refused with `conflict`, so a second tablet can't push out the first by accident. Someone with only
`doorman.pair` can replace devices they paired themselves, unless the device now has permissions they lack; anyone
else's needs `doorman.team`.

## Local development and tests

Test sign-in is off unless you turn it on with `testSignIn: true`. Turn it on only where the public can't reach
the app, such as your own personal development stage or a test stage behind its own access control, deciding from an
explicit list so any other stage stays off:

```ts
const testSignIn = ["dev-alex"].includes(Resource.App.stage); // never a stage the public can reach

createDoorman({
  // ...
  testSignIn,
  codes: testSignIn ? fixedCode(Resource.DevSignInCode.value) : twilioVerify({ /* ... */ }),
  consent: CONSENT, // checked with the fixed code too, so your stage behaves like production
});
```

With `testSignIn`:

- `fixedCode(code)` accepts your chosen code (6–10 digits) for every number on the team and sends nothing.
- `createTestPrincipal({ name, roles })` returns an API key (`doorman_test_…`) once, for test runners. Send it as
  `Authorization: Bearer <key>`. Keys are stored hashed and revoked by removing the principal.
  Names are unique, so against a table that persists between runs, remove the principal or vary its name.
- `doormanHono` accepts `devOrigins` (e.g. `http://localhost:5173`) and `secureCookie: false` for plain http.

Without it, all of these are refused.

### Timed real sign-in

A test stage can use the fixed code most of the time and real codes for a while, to try the real sign-in or to show
the app to people. Give doorman both providers:

```ts
createDoorman({
  // ...
  testSignIn,
  codes: twilioVerify({ /* ... */ }),
  testCodes: testSignIn ? fixedCode(Resource.DevSignInCode.value) : undefined,
  consent: CONSENT,
});
```

- `testCodes` is used unless real sign-in is on. Real sign-in is on until the time in `realSignInUntil` (a number,
  epoch milliseconds) on the table's item `pk: "SETTINGS"`, `sk: "signin"`. It's an end time, so it ends by itself.
- Your deployment tooling writes that item. doorman has no route for it, and only reads it.
- A change applies within 10 seconds. While real sign-in is on, the fixed code is refused; texts are counted, limited
  and recorded as consent like any other. Test API keys keep working.
- A code sent just before the end can't be used after it: ask for a new one.
- Keep the stage behind its own access control whenever the fixed code is in use. If you open the stage to show it to
  people, turn real sign-in on at least 10 seconds before, and close the stage again no later than `realSignInUntil`.
- If the setting can't be read, sign-in fails. It never falls back to the fixed code.

`testCodes` needs `testSignIn: true` and a real provider in `codes`.

## Deployment requirements

- **A trusted client address.** `doormanHono` needs an `ip` function that reads an address your infrastructure sets
  and clients can't. With CloudFront, use `cloudFrontViewerIp` with an origin secret (as in the Quickstart), or with
  `reachableOnlyThroughCloudFront: true` when the function can't be reached any other way (for example a function
  URL with IAM auth and origin access control). Requests without a trusted address are refused.
- **Your own origin.** Pass the app's public origin as `origin`; state-changing requests from other origins are refused.
- **Twilio protections.** Turn on Fraud Guard and limit Geo Permissions to the countries you serve.
- **A code provider that limits attempts per code.** doorman leaves wrong-guess limits per code to the provider.
  `twilioVerify` does this. A custom `CodeProvider` must do it too.

Sign-in is rate limited, texting has daily ceilings (`limits`), and sign-in answers are the same, and take the same
time, whatever the number. Logs are structured JSON events (`signin.code_sent`,
`signin.failed`, `signin.consent_recorded`, `signin.opted_out`, `team.changed`, `role.changed`, …) with phone
numbers masked.

**Audit trail.** Every team and role change is an event saying what changed and, when a member made it, who (`by`):
`team.added`, `team.changed` (with the roles `from` and to, and for a new name `fromName` and `name`), `team.removed`,
`team.signed_out`, `team.identity_linked`, `team.identity_unlinked`, `team.device_paired`, `role.created`,
`role.changed` (with the permissions `from` and to) and `role.deleted` (with what the role held). Someone changing
their own name is `profile.changed`, with the same `by`, `fromName` and `name`. The events for adding, pairing and
removing include the `name`, so an ID in an older event can be traced to someone who has since left. Three events have
no `by`: `team.admin_added` (a configured admin's first sign-in), `team.admin_removed` (their number left `admins`;
logged on the next request) and `team.test_created`. doorman doesn't store them: they go wherever the `log` option
sends them, by default one JSON line on stdout, which on Lambda means the function's CloudWatch log group. Keep the
events as long as your audit needs, for example by setting the function's log retention or sending these events to a
log of their own.

Phone numbers default to the US and Canada (`usPhone`). Pass your own `phone` parser to accept others.

## Consent records

Texting a sign-in code needs the recipient's consent, and evidence of it. In the US and Canada, Twilio's
[Verify consent policy](https://www.twilio.com/docs/verify/consent-opt-in) asks the screen where a code is requested
to show "Message and data rates may apply" with a link to your Terms and Privacy Policy, and asks you to store
evidence of each consent event and give it to Twilio on request. Twilio doesn't keep it for you. doorman does, in
the app's table:

- **What the screen shows** is the app's `consent` notice: its exact wording, the terms link, and a version. A real
  code provider requires one. The screen sends the version it showed with each code request, and requests without
  the current version are refused, so a record always names what the person saw.
- **Opt-in, before every text.** Entering a number under the notice and asking for a code is the consent. Before
  each real text doorman writes a record: the time, the number, the notice, the client address, the browser's
  User-Agent, the page (origin and path), the person (principal ID) and, after the send, Twilio's Verification SID,
  which matches the record to Twilio's own logs. If the record can't be written, no text is sent. These are the
  details the CTIA's Messaging Principles and Best Practices (5.1.2) list for documenting opt-in.
- **Opt-out.** When the provider refuses a send because the recipient has unsubscribed (Twilio error
  [21610](https://www.twilio.com/docs/api/errors/21610)), doorman writes an `opt_out` record.
- **Nothing for strangers.** Numbers that aren't on the team are never texted, so nothing about them is stored. The
  fixed-code provider sends nothing and records nothing.
- **Kept indefinitely.** Records have no expiry, and removing someone from the team leaves them, since they're
  evidence of texts that were sent. Say so in your privacy policy.

To read one number's records (for example when Twilio asks), query its partition and the notices they name:

```sh
aws dynamodb query --table-name <table> \
  --key-condition-expression "pk = :pk" \
  --expression-attribute-values '{":pk":{"S":"CONSENT#+12025550123"}}'
aws dynamodb query --table-name <table> \
  --key-condition-expression "pk = :pk" \
  --expression-attribute-values '{":pk":{"S":"CONSENT_NOTICE"}}'
```

The layout is in [docs/schema.md](docs/schema.md).

## Storage

One table per app, shaped like `doormanTable` (`pk`, `sk`, TTL on `expires`). The item layout is in
[docs/schema.md](docs/schema.md). It's the same for every app, so one doorman release reads them all.

## Twilio setup

1. A Twilio account, optionally with a [subaccount](https://www.twilio.com/docs/iam/api/subaccounts) per app or
   client, so usage is reported separately.
2. A Verify service (code length 6), with Fraud Guard on and Geo Permissions limited to your countries.
3. An API key for the server (not the account's auth token), stored as secrets.

Recipients must consent to receive codes under [Twilio's Messaging Policy](https://www.twilio.com/en-us/legal/messaging-policy):
show the notice and keep the records described in [Consent records](#consent-records).

## Development

```
npm ci
npm test        # node --test, no AWS or Twilio needed
npm run typecheck
npm run lint
```

## License

MIT
