import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { cloudFrontViewerIp, type DoormanEnv, doormanHono } from "../src/hono.ts";
import { ADMIN, OWNER, STAFF, setup } from "./helpers.ts";

const ORIGIN = "https://app.example.com";

function app() {
  const t = setup();
  const auth = doormanHono(t.d, { origin: ORIGIN, devOrigins: ["http://localhost:5173"], ip: cloudFrontViewerIp() });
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
  test("reads the viewer address, IPv4 and IPv6", () => {
    const ip = cloudFrontViewerIp();
    assert.equal(ip(req({ "cloudfront-viewer-address": "192.0.2.1:443" })), "192.0.2.1");
    assert.equal(ip(req({ "cloudfront-viewer-address": "2001:db8::1:443" })), "2001:db8::1");
    assert.equal(ip(req({})), undefined);
  });
  test("with an origin secret, refuses requests that didn't come through the distribution", () => {
    const ip = cloudFrontViewerIp({ originSecret: { header: "x-origin-verify", value: "s3cret-example" } });
    const viewer = { "cloudfront-viewer-address": "192.0.2.1:443" };
    assert.equal(ip(req(viewer)), undefined);
    assert.equal(ip(req({ ...viewer, "x-origin-verify": "wrong" })), undefined);
    assert.equal(ip(req({ ...viewer, "x-origin-verify": "s3cret-example" })), "192.0.2.1");
  });
});

test("cookies use the __Host- prefix when secure", async () => {
  const t = setup();
  const auth = doormanHono(t.d, { origin: ORIGIN, ip: cloudFrontViewerIp() });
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
