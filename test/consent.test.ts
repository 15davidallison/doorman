import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { type DoormanEnv, doormanHono } from "../src/hono.ts";
import { CodeProviderError, createDoorman, fixedCode, type Item, MemoryStore } from "../src/index.ts";
import { ADMIN, CONSENT, IP, recordingProvider, ROLES, START, STAFF, STRANGER, setup } from "./helpers.ts";

/** A doorman with a real provider whose sends return `ref`, and the admin's first sign-in done. */
async function realApp(over: Parameters<typeof setup>[0] = {}) {
  const codes = recordingProvider("424242");
  const t = setup({ codes, ...over });
  const admin = await t.d.checkSignIn(ADMIN, "424242", IP);
  assert.ok(admin.ok);
  const staff = await t.d.addPerson(admin.principal, { phone: STAFF, name: "Sam", roles: ["staff"] });
  return { ...t, codes, staffId: staff.id };
}

const records = (t: { store: MemoryStore }, phone: string) => t.store.query(`CONSENT#${phone}`);

describe("configuration", () => {
  test("a real provider needs a consent notice", () => {
    assert.throws(() => createDoorman({ store: new MemoryStore(), codes: recordingProvider(), roles: ROLES }), /consent/);
  });
  test("refuses a malformed notice", () => {
    const base = { store: new MemoryStore(), codes: recordingProvider(), roles: ROLES };
    assert.throws(() => createDoorman({ ...base, consent: { ...CONSENT, version: "has spaces" } }), /version/);
    assert.throws(() => createDoorman({ ...base, consent: { ...CONSENT, notice: " " } }), /notice/);
    assert.throws(() => createDoorman({ ...base, consent: { ...CONSENT, termsUrl: "http://example.com/terms" } }), /termsUrl/);
    assert.ok(createDoorman({ ...base, consent: { ...CONSENT, termsUrl: "https://example.com/terms" } }));
  });
  test("the fixed-code provider works without one", async () => {
    const d = createDoorman({ store: new MemoryStore(), codes: fixedCode("123456"), testSignIn: true, roles: ROLES, admins: [ADMIN], minSignInMs: 0, log: () => {} });
    assert.deepEqual(await d.startSignIn(ADMIN, IP), { ok: true });
  });
});

describe("the notice version", () => {
  test("a missing or outdated version is refused, for every number alike", async () => {
    const { d, codes } = await realApp();
    for (const phone of [STAFF, STRANGER]) {
      assert.deepEqual(await d.startSignIn(phone, IP), { ok: false, error: "consent_required" });
      assert.deepEqual(await d.startSignIn(phone, IP, { consentVersion: "2029-01-01" }), { ok: false, error: "consent_required" });
    }
    assert.deepEqual(codes.sent, []);
  });

  test("is required with the fixed-code provider too, so test stages behave like production", async () => {
    const { d } = setup();
    assert.deepEqual(await d.startSignIn(ADMIN, IP), { ok: false, error: "consent_required" });
    assert.deepEqual(await d.startSignIn(ADMIN, IP, START), { ok: true });
  });
});

describe("opt-in records", () => {
  test("one per text, written before the send, with the evidence", async () => {
    const { d, store, staffId, tick, events } = await realApp();
    tick(31_000);
    const ok = await d.startSignIn(STAFF, IP, {
      ...START,
      userAgent: "Mozilla/5.0 (Example)\u0000",
      page: "https://app.example.com/sign-in?next=/menu#top",
    });
    assert.deepEqual(ok, { ok: true });
    const [r] = await records({ store }, STAFF);
    assert.match(r.sk, /^2030-01-01T00:00:31\.000Z#[A-Za-z0-9_-]{8}$/);
    assert.equal(r.expires, undefined, "never expires");
    assert.deepEqual(
      { ...r, pk: undefined, sk: undefined, notice: undefined },
      {
        pk: undefined,
        sk: undefined,
        notice: undefined,
        type: "opt_in",
        method: "sign_in_form",
        channel: "sms",
        at: Date.UTC(2030, 0, 1, 0, 0, 31),
        version: CONSENT.version,
        ip: IP,
        userAgent: "Mozilla/5.0 (Example)",
        page: "https://app.example.com/sign-in",
        principalId: staffId,
      },
    );
    // The notice's exact wording is stored once, under the key the record names.
    const notice = await store.get("CONSENT_NOTICE", String(r.notice));
    assert.equal(notice?.notice, CONSENT.notice);
    assert.equal(notice?.termsUrl, CONSENT.termsUrl);
    assert.equal(notice?.version, CONSENT.version);
    assert.ok(String(r.notice).startsWith(`${CONSENT.version}#`));
    assert.ok(events.some((e) => e.event === "signin.consent_recorded" && e.data.phone === "…0102"));
    assert.ok(!JSON.stringify(events).includes(STAFF), "logs mask the number");
  });

  test("a configured admin's first request has no principal yet, and is still recorded", async () => {
    const codes = recordingProvider();
    const t = setup({ codes });
    assert.deepEqual(await t.d.startSignIn(ADMIN, IP, START), { ok: true });
    const [r] = await records(t, ADMIN);
    assert.equal(r.type, "opt_in");
    assert.equal(r.principalId, undefined);
  });

  test("strangers, the fixed code and refused requests record nothing", async () => {
    const real = await realApp();
    real.tick(31_000);
    await real.d.startSignIn(STRANGER, IP, START);
    assert.deepEqual(await records(real, STRANGER), []);
    assert.deepEqual(await real.store.query("CONSENT_NOTICE"), [], "nothing texted yet since the admin's sign-in");

    const fixed = setup();
    await fixed.d.startSignIn(ADMIN, IP, START);
    assert.deepEqual(await records(fixed, ADMIN), []);
  });

  test("the provider's ID for the send is added to the record", async () => {
    const t = await realApp();
    t.codes.send = async () => ({ ref: "VEexample" });
    t.tick(31_000);
    await t.d.startSignIn(STAFF, IP, START);
    assert.equal((await records(t, STAFF))[0].providerRef, "VEexample");
  });

  test("if the record can't be written, no text is sent", async () => {
    const t = await realApp();
    const put = t.store.put.bind(t.store);
    t.store.put = async (item: Item, o) => {
      if (item.pk.startsWith("CONSENT#")) throw new Error("throttled");
      return put(item, o);
    };
    t.tick(31_000);
    await assert.rejects(t.d.startSignIn(STAFF, IP, START), /throttled/);
    assert.deepEqual(t.codes.sent, []);
    const day = (await t.store.query("RATE")).find((i) => i.sk.startsWith("texts#"));
    assert.equal(day?.n, 0, "the day's text count is given back");
  });

  test("a changed wording under the same version gets its own notice item", async () => {
    const t = await realApp();
    t.tick(31_000);
    await t.d.startSignIn(STAFF, IP, START);
    const reworded = createDoorman({
      store: t.store,
      codes: recordingProvider(),
      roles: ROLES,
      consent: { ...CONSENT, notice: "Msg & data rates may apply. Terms" },
      minSignInMs: 0,
      log: () => {},
      now: () => t.clock.now,
    });
    t.tick(31_000);
    await reworded.startSignIn(STAFF, IP, START);
    const notices = await t.store.query("CONSENT_NOTICE");
    assert.equal(notices.length, 2);
    const [first, second] = await records(t, STAFF);
    assert.notEqual(first.notice, second.notice);
  });
});

describe("opt-out records", () => {
  test("a provider refusal because the number opted out is recorded", async () => {
    const t = await realApp();
    t.codes.send = async () => {
      throw new CodeProviderError("opted_out", "send: HTTP 400 (Twilio 21610)", true);
    };
    t.tick(31_000);
    assert.deepEqual(await t.d.startSignIn(STAFF, IP, START), { ok: true }, "the same answer as always");
    const all = await records(t, STAFF);
    assert.deepEqual(all.map((r) => r.type).sort(), ["opt_in", "opt_out"]);
    const optOut = all.find((r) => r.type === "opt_out") as Item;
    assert.equal(optOut.method, "provider_refused");
    assert.equal(optOut.principalId, t.staffId);
    assert.match(String(optOut.detail), /21610/);
    assert.ok(t.events.some((e) => e.event === "signin.opted_out"));
  });

  test("other send failures record no opt-out", async () => {
    const t = await realApp();
    t.codes.send = async () => {
      throw new CodeProviderError("unavailable", "send: HTTP 500", true);
    };
    t.tick(31_000);
    await t.d.startSignIn(STAFF, IP, START);
    assert.deepEqual((await records(t, STAFF)).map((r) => r.type), ["opt_in"]);
  });

  test("an opt-out record that can't be written changes nothing about the answer", async () => {
    const t = await realApp();
    t.codes.send = async () => {
      throw new CodeProviderError("opted_out", "send: HTTP 400 (Twilio 21610)", true);
    };
    const put = t.store.put.bind(t.store);
    t.store.put = async (item: Item, o) => {
      if (item.type === "opt_out") throw new Error("throttled");
      return put(item, o);
    };
    t.tick(31_000);
    assert.deepEqual(await t.d.startSignIn(STAFF, IP, START), { ok: true }, "the same answer as for a stranger");
    assert.deepEqual((await records(t, STAFF)).map((r) => r.type), ["opt_in"]);
    assert.ok(t.events.some((e) => e.event === "signin.opt_out_failed"));
  });
});

describe("over HTTP", () => {
  test("/start passes the version, the User-Agent and the page", async () => {
    const t = await realApp();
    const auth = doormanHono(t.d, { origin: "https://app.example.com", ip: () => IP });
    const app = new Hono<DoormanEnv>().route("/api/auth", auth.routes);
    t.tick(31_000);
    const send = (body: unknown) =>
      app.request("/api/auth/start", {
        method: "POST",
        headers: {
          origin: "https://app.example.com",
          "content-type": "application/json",
          "user-agent": "ExampleBrowser/1.0",
          referer: "https://app.example.com/sign-in?x=1",
        },
        body: JSON.stringify(body),
      });
    const refused = await send({ phone: STAFF });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "consent_required" });
    assert.equal((await send({ phone: STAFF, consentVersion: CONSENT.version })).status, 200);
    const [r] = await records(t, STAFF);
    assert.equal(r.userAgent, "ExampleBrowser/1.0");
    assert.equal(r.page, "https://app.example.com/sign-in");
  });
});
