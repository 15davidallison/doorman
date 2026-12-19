# doorman

Phone sign-in, roles and team management for web apps on AWS, deployed **inside each app** rather than run as a
shared service.

- **Sign in with a texted code.** [Twilio Verify](https://www.twilio.com/docs/verify/api) makes, sends and checks
  the codes; doorman never sees a real one. Only people on the team get a text. Every other number gets the same
  answer and no text, so a stranger costs nothing and the answer doesn't reveal who's on the team.
- **Roles you define, checked on every request.** An app declares its roles and what each may do. Removing someone or
  changing their role takes effect on their next request.
- **Team management in your own screens.** Owners add, edit and remove people, pair devices and sign people out
  everywhere through a small API. doorman draws no UI: you get React hooks and build the screens to match your app.
- **Devices.** A shared tablet pairs from a signed-in manager's phone and stays signed in while it's in use.
- **Test principals.** Revocable API keys for test runners, refused on production.
- **Your data stays in your app.** One DynamoDB table per app, in the app's own AWS account. There's no central
  server, so one app's outage or departure doesn't affect another.

doorman is written for [SST](https://sst.dev) v4 apps with a [Hono](https://hono.dev) API, and ships TypeScript
source. It's versioned by git tag; see [CHANGELOG.md](CHANGELOG.md).

## Install

```
npm i --save-exact github:15davidallison/doorman#v0.1.0
```

Set `"allowImportingTsExtensions": true` in your `tsconfig.json`: the package ships TypeScript source and your
typecheck reads it. Install the peer dependencies for the entry points you use: `hono` for `doorman/hono`,
`@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb` for `doorman/dynamo`, `react` for `doorman/react`.

| Entry point | What it holds |
|---|---|
| `doorman` | `createDoorman`, code providers, phone parsing, `MemoryStore` |
| `doorman/hono` | The routes to mount, plus `authenticate`, `requirePermission`, `sameOrigin` middleware |
| `doorman/dynamo` | `DynamoStore` and `doormanTable` (the table's shape for SST) |
| `doorman/client` | Browser fetch wrappers |
| `doorman/react` | `useDoorman`, `useSignIn`, `useTeam` |

## Quickstart

**1. The table and secrets** (`sst.config.ts`):

```ts
const { doormanTable } = await import("doorman/dynamo");

const auth = new sst.aws.Dynamo("Doorman", {
  ...doormanTable,
  transform: { table: { pointInTimeRecovery: { enabled: true } } },
});
const twilioKeySid = new sst.Secret("TwilioApiKeySid");
const twilioKeySecret = new sst.Secret("TwilioApiKeySecret");
const twilioService = new sst.Secret("TwilioVerifyServiceSid");
const admins = new sst.Secret("DoormanAdmins"); // comma-separated phone numbers

new sst.aws.Function("Api", {
  handler: "api/lambda.handler",
  link: [auth, twilioKeySid, twilioKeySecret, twilioService, admins],
});
```

Set the secrets per stage with `sst secret set <Name> --stage <stage>` (they're only needed where real texts go out).

**2. The API** (Hono):

```ts
import { Hono } from "hono";
import { Resource } from "sst";
import { createDoorman, fixedCode, twilioVerify } from "doorman";
import { DynamoStore } from "doorman/dynamo";
import { type DoormanEnv, doormanHono } from "doorman/hono";

const production = process.env.STAGE === "production";

const doorman = createDoorman({
  store: new DynamoStore(Resource.Doorman.name),
  production,
  codes: production
    ? twilioVerify({
        apiKeySid: Resource.TwilioApiKeySid.value,
        apiKeySecret: Resource.TwilioApiKeySecret.value,
        serviceSid: Resource.TwilioVerifyServiceSid.value,
      })
    : fixedCode(), // every non-production stage: code 123456, nothing sent
  roles: {
    owner: ["doorman.team", "menu.edit", "orders.refund"],
    staff: ["menu.edit"],
    tablet: ["orders.view"],
  },
  admins: (Resource.DoormanAdmins.value ?? "").split(",").filter(Boolean),
});

const auth = doormanHono(doorman, { origin: "https://app.example.com", devOrigins: ["http://localhost:5173"] });

const app = new Hono<DoormanEnv>();
app.route("/api/auth", auth.routes);
app.use("/api/*", auth.authenticate, auth.sameOrigin);
app.post("/api/menu", auth.requirePermission("menu.edit"), async (c) => {
  // c.get("principal") is the signed-in principal, with current roles and permissions
  return c.json({ ok: true });
});
```

**3. The screens** (React):

```tsx
import { doormanClient } from "doorman/client";
import { useDoorman, useSignIn } from "doorman/react";

const client = doormanClient("/api/auth");

function App() {
  const { principal, setPrincipal, can } = useDoorman(client);
  if (principal === undefined) return null;
  if (!principal) return <SignIn onSignedIn={setPrincipal} />;
  return <Menu editable={can("menu.edit")} />;
}

function SignIn({ onSignedIn }) {
  const s = useSignIn(client, onSignedIn);
  // Render a phone form that calls s.start(phone) on submit, then a code form that calls s.check(code) on submit.
  // s.error is "invalid_phone", "invalid_code", "rate_limited", "unavailable" or "network".
}
```

`useTeam(client)` gives an owner's team screen its list and the add, update, remove, sign-out-everywhere and
approve-pairing calls.

## Roles and permissions

- An app's roles map role names to permission strings. `"*"` means every permission.
- **`admin` is built in** and grants everything. It can't be granted through the API: admins are the phone numbers
  in the `admins` option. Removing a number from configuration revokes it completely: its sessions end, it can't
  sign in, and the number can be added again as an ordinary member.
- **`doorman.team`** lets someone see the team, add and change people, and pair devices.
- **You can grant only what you hold.** A role can be granted only by someone who has every permission in it. Nobody
  can change or remove themselves, an admin, or anyone with permissions they don't have.

## Sessions

| | Signed out after | Notes |
|---|---|---|
| People | 30 days without use, or 1 year after signing in | Each use restarts the 30 days |
| Devices | 30 days without use | No yearly limit: a tablet used weekly stays signed in |

Both are configurable (`sessions` option). Sessions are random IDs in an `HttpOnly`, `Secure`, `SameSite=Lax`
cookie; only a hash is stored. Every request reads the principal's current roles. Removing a member, or **sign out
everywhere**, ends their sessions immediately.

## Device pairing

1. The device calls `POST /pair` and shows the code (e.g. `K7RM-2QXD`, valid 10 minutes). A private token goes into
   an `HttpOnly` cookie on the device.
2. A signed-in member with `doorman.team` enters the code and picks the device's name and roles
   (`POST /pair/:code/approve`).
3. The device polls `GET /pair/:code`. Once approved, it gets its own session. The code works once, and only with
   the device's token.

## Non-production and tests

- `fixedCode()` accepts `123456` for every number on the team and sends nothing. `createDoorman` refuses it when
  `production` is true.
- `createTestPrincipal({ name, roles })` returns an API key (`doorman_test_…`) once. Send it as
  `Authorization: Bearer <key>`. Keys are stored hashed, are revoked by removing the principal, and never work in
  production, even if one is copied into a production table.

## Limits and abuse controls

- Per IP: 30 code requests and 60 code checks per hour.
- Per number *and* IP: one code per 30 seconds and 5 per hour; 10 checks per 15 minutes. Someone who knows a
  member's number can't use up that member's limits from their own address. Each number also has a ceiling of 20
  codes a day across all addresses, to bound cost.
- The IP address comes from CloudFront's `CloudFront-Viewer-Address` header. Without CloudFront in front, pass
  `ip` to `doormanHono` (from a header only your proxy can set). Otherwise every caller shares one address and the
  per-IP limits act as global ones. The client-controlled `X-Forwarded-For` is never used by default.
- A daily cap on texts (`textsPerDay`, default 50), enforced atomically. A failed send doesn't count. Twilio's own
  rate limits and Fraud Guard apply on top; wrong guesses also count toward Twilio's attempts on that code. Restrict
  your Verify service to the countries you serve.
- Sign-in calls take a minimum time (`minSignInMs`, default 800 ms plus jitter), so a stranger's number doesn't
  answer faster than a team member's.
- Logs are structured JSON events (`signin.code_sent`, `signin.failed`, `team.changed`, …) with phone numbers masked
  to the last four digits.

Phone numbers default to the US and Canada (`usPhone`). Pass your own `phone` parser to accept others.

## Storage

One table per app, shaped like `doormanTable` (`pk`, `sk`, TTL on `expires`). The item layout is in
[docs/schema.md](docs/schema.md). It's the same for every app, so one doorman release reads them all.

## Twilio setup

1. A Twilio account, optionally with a [subaccount](https://www.twilio.com/docs/iam/api/subaccounts) per app or
   client, so usage is reported separately.
2. A Verify service (code length 6), with Fraud Guard on and Geo Permissions limited to your countries.
3. An API key for the server (not the account's auth token), stored as secrets.

Recipients must consent to receive codes under [Twilio's Messaging Policy](https://www.twilio.com/en-us/legal/messaging-policy).

## Development

```
npm ci
npm test        # node --test, no AWS or Twilio needed
npm run typecheck
npm run lint
```

## License

MIT
