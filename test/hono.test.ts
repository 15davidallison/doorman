import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { cloudFrontViewerIp, type DoormanEnv, doormanHono, viewerKey } from "../src/hono.ts";
import { ADMIN, OWNER, STAFF, setup } from "./helpers.ts";

const ORIGIN = "https://app.example.com";

function app() {
  const t = setup();
  const auth = doormanHono(t.d, { origin: ORIGIN, devOrigins: ["http://localhost:5173"], ip: cloudFrontViewerIp({ reachableOnlyThroughCloudFront: true }) });
  const a = new Hono<DoormanEnv>();
  a.route("/api/auth", auth.routes);
  a.use("/api/*", auth.authenticate);
  a.post("/api/hot", auth.sameOrigin, auth.requirePermission("hot.press"), (c) => c.json({ ok: true }));
  a.get("/api/menu", (c) => c.json({ who: c.get("principal")?.name ?? null }));

  let cookies: Record<string, string> = {};
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await a.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        "cloudfront-viewer-address": "192.0.2.1:443",
        cookie: Object.entries(cookies)
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
        ...(body !== undefined && { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(";");
      const [k, v] = kv.split("=");
      if (v === "" || /Max-Age=0/i.test(sc)) delete cookies[k];
      else cookies[k] = v;
    }
    return { status: r.status, body: (await r.json()) as Record<string, unknown>, setCookie: r.headers.getSetCookie() };
  }
  const signIn = async (phone: string) => {
    t.tick(31_000);
    await call("POST", "/api/auth/start", { phone });
    return call("POST", "/api/auth/check", { phone, code: "123456" });
  };
  return { ...t, call, signIn, reset: () => (cookies = {}), cookies: () => cookies };
}

describe("hono routes", () => {
  test("sign in sets a secure HttpOnly cookie; /me and sign-out work", async () => {
    const a = app();
    const r = await a.signIn(ADMIN);
    assert.equal(r.status, 200);
    assert.deepEqual((r.body.principal as { roles: string[] }).roles, ["admin"]);
    assert.ok(!JSON.stringify(r.body).includes("5550100"), "no phone number in the response");
    const sc = r.setCookie.find((c) => c.startsWith("__Host-doorman_session="));
    assert.match(sc ?? "", /HttpOnly/);
    assert.match(sc ?? "", /Secure/);
    assert.match(sc ?? "", /SameSite=Lax/);
    assert.equal((await a.call("GET", "/api/auth/me")).status, 200);
    assert.equal((await a.call("GET", "/api/menu")).body.who, "Admin");
    await a.call("POST", "/api/auth/sign-out");
    assert.equal((await a.call("GET", "/api/auth/me")).status, 401);
    assert.equal((await a.call("GET", "/api/menu")).body.who, null);
  });

  test("refuses state-changing calls from other origins", async () => {
    const a = app();
    const r = await a.call("POST", "/api/auth/start", { phone: ADMIN }, { origin: "https://evil.example" });
    assert.equal(r.status, 403);
    assert.equal((await a.call("POST", "/api/auth/start", { phone: ADMIN }, { origin: "http://localhost:5173" })).status, 200);
  });

  test("sign-in errors map to statuses", async () => {
    const a = app();
    assert.equal((await a.call("POST", "/api/auth/start", { phone: "nope" })).status, 400);
    assert.equal((await a.call("POST", "/api/auth/check", { phone: ADMIN, code: "000000" })).status, 400);
  });

  test("permissions guard the app's own routes", async () => {
    const a = app();
    assert.equal((await a.call("POST", "/api/hot")).status, 401);
    await a.signIn(ADMIN);
    const added = await a.call("POST", "/api/auth/team", { phone: STAFF, name: "Sam", roles: ["tablet"] });
    assert.equal(added.status, 201);
    assert.equal((await a.call("POST", "/api/hot")).status, 200);
    a.reset();
    await a.signIn(STAFF);
    assert.equal((await a.call("POST", "/api/hot")).status, 200);
    assert.equal((await a.call("GET", "/api/auth/team")).status, 403);
  });

  test("team errors carry their status", async () => {
    const a = app();
    await a.signIn(ADMIN);
    await a.call("POST", "/api/auth/team", { phone: OWNER, name: "Olive", roles: ["owner"] });
    const dup = await a.call("POST", "/api/auth/team", { phone: OWNER, name: "Olive", roles: ["owner"] });
    assert.equal(dup.status, 409);
    assert.equal((await a.call("DELETE", "/api/auth/team/nobody")).status, 404);
  });

  test("a device pairs through the routes", async () => {
    const a = app();
    await a.signIn(ADMIN);
    const manager = a.cookies()["__Host-doorman_session"];
    a.reset();
    const p = await a.call("POST", "/api/auth/pair");
    const code = String(p.body.code);
    assert.equal((await a.call("GET", `/api/auth/pair/${code}`)).body.status, "pending");
    const device = { ...a.cookies() };
    a.reset();
    a.cookies()["__Host-doorman_session"] = manager;
    assert.equal((await a.call("POST", `/api/auth/pair/${code}/approve`, { name: "Tablet", roles: ["tablet"] })).status, 201);
    a.reset();
    Object.assign(a.cookies(), device);
    const done = await a.call("GET", `/api/auth/pair/${code}`);
    assert.equal(done.body.status, "approved");
    assert.equal((await a.call("GET", "/api/auth/me")).status, 200);
    assert.equal((await a.call("POST", "/api/hot")).status, 200);
  });

  test("a test API key works as a bearer token with testSignIn", async () => {
    const a = app();
    const { key } = await a.d.createTestPrincipal({ name: "CI", roles: ["staff"] });
    assert.equal((await a.call("POST", "/api/hot", undefined, { authorization: `Bearer ${key}` })).status, 200);
    assert.equal((await a.call("POST", "/api/hot", undefined, { authorization: "Bearer doorman_test_x" })).status, 401);
  });

  test("sign-in calls without a trusted address are refused", async () => {
    const a = app();
    const r = await a.call("POST", "/api/auth/start", { phone: ADMIN }, { "cloudfront-viewer-address": "", "x-forwarded-for": "203.0.113.9" });
    assert.equal(r.status, 400);
  });

  test("an ip function is required", () => {
    const t = setup();
    assert.throws(() => doormanHono(t.d, { origin: ORIGIN } as never), /ip function/);
  });
});

describe("cloudFrontViewerIp", () => {
  const req = (headers: Record<string, string>) =>
    ({ req: { header: (n: string) => headers[n.toLowerCase()] } }) as never;
  const SECRET = "an-example-origin-secret-of-40-characters";

  test("needs an origin secret of at least 32 characters, or the named opt-out", () => {
    assert.throws(() => cloudFrontViewerIp(undefined as never), /originSecret/);
    assert.throws(() => cloudFrontViewerIp({} as never), /originSecret/);
    assert.throws(() => cloudFrontViewerIp({ originSecret: { header: "x-origin-verify", value: "" } }), /32/);
    assert.throws(() => cloudFrontViewerIp({ originSecret: { header: "x-origin-verify", value: "short" } }), /32/);
  });

  test("with an origin secret, refuses requests that didn't come through the distribution", () => {
    const ip = cloudFrontViewerIp({ originSecret: { header: "x-origin-verify", value: SECRET } });
    const viewer = { "cloudfront-viewer-address": "192.0.2.1:443" };
    assert.equal(ip(req(viewer)), undefined);
    assert.equal(ip(req({ ...viewer, "x-origin-verify": "wrong" })), undefined);
    assert.equal(ip(req({ ...viewer, "x-origin-verify": SECRET })), "192.0.2.1");
  });
});

describe("viewerKey", () => {
  test("IPv4 with a port", () => {
    assert.equal(viewerKey("198.51.100.17:443"), "198.51.100.17");
    assert.equal(viewerKey("198.51.100.17"), undefined); // no port: refused, not truncated
    assert.equal(viewerKey("300.1.1.1:443"), undefined);
  });
  test("IPv6 is grouped by /64", () => {
    assert.equal(viewerKey("2001:db8:aa:bb:1:2:3:4:443"), "2001:db8:aa:bb::/64");
    assert.equal(viewerKey("2001:db8:aa:bb:ffff::9:443"), "2001:db8:aa:bb::/64");
    assert.equal(viewerKey("2001:0DB8::1:443"), "2001:db8:0:0::/64");
    assert.equal(viewerKey("::ffff:192.0.2.1:443"), "192.0.2.1");
  });
  test("refuses anything else", () => {
    for (const bad of [undefined, "", "nonsense", "2001:db8::1::2:443", "2001:db8:zz::1:443", "1:2:3:4:5:6:7:8:9:443"]) {
      assert.equal(viewerKey(bad), undefined, String(bad));
    }
  });
});

test("cookies use the __Host- prefix when secure", async () => {
  const t = setup();
  const auth = doormanHono(t.d, { origin: ORIGIN, ip: cloudFrontViewerIp({ reachableOnlyThroughCloudFront: true }) });
  const a = new Hono<DoormanEnv>();
  a.route("/a", auth.routes);
  t.tick(31_000);
  const r = await a.request(`${ORIGIN}/a/check`, {
    method: "POST",
    headers: { origin: ORIGIN, "cloudfront-viewer-address": "192.0.2.1:443", "content-type": "application/json" },
    body: JSON.stringify({ phone: ADMIN, code: "123456" }),
  });
  assert.match(r.headers.get("set-cookie") ?? "", /^__Host-doorman_session=.*Path=\/.*Secure/);
});
