import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, DoormanError, fixedCode, MemoryStore } from "../src/index.ts";
import { ADMIN, CONSENT, IP, OWNER, ROLES, recordingProvider, STAFF, START, STRANGER, setup, signIn } from "./helpers.ts";

const DAY = 86400_000;

async function withOwnerAndStaff(over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
  const owner = await t.d.addPerson(admin, { phone: OWNER, name: "Olive Owner", roles: ["owner"] });
  const staff = await t.d.addPerson(admin, { phone: STAFF, name: "Sam Staff", roles: ["staff"] });
  return { ...t, admin, ownerId: owner.id, staffId: staff.id };
}

describe("configuration", () => {
  test("refuses a fixed-code provider without testSignIn", () => {
    assert.throws(() => createDoorman({ store: new MemoryStore(), codes: fixedCode("123456"), roles: {} }), /fixed-code/);
  });
  test("admin is built in and can't be redefined", () => {
    assert.throws(
      () => createDoorman({ store: new MemoryStore(), codes: recordingProvider(), consent: CONSENT, roles: { admin: [] } }),
      /built in/,
    );
  });
  test("refuses an admins entry that isn't a phone number", () => {
    assert.throws(() => setup({ admins: ["not a number"] }), /admins/);
  });
});

describe("sign-in", () => {
  test("a configured admin signs in and gets every permission", async () => {
    const { d, tick } = setup();
    const { principal } = await signIn(d, ADMIN, tick);
    assert.deepEqual(principal.roles, ["admin"]);
    assert.ok(d.can(principal, "anything.at.all"));
  });

  test("a stranger gets the same answer and no text", async () => {
    const codes = recordingProvider();
    const { d } = setup({ codes });
    assert.deepEqual(await d.startSignIn(STRANGER, IP, START), { ok: true });
    assert.deepEqual(codes.sent, []);
    assert.deepEqual(await d.checkSignIn(STRANGER, "424242", IP), { ok: false, error: "invalid_code" });
  });

  test("a team member gets a text and signs in with the provider's code", async () => {
    const codes = recordingProvider("424242");
    const { d, tick } = setup({ codes });
    const admin = await d.checkSignIn(ADMIN, "424242", IP);
    assert.ok(admin.ok);
    await d.addPerson(admin.principal, { phone: STAFF, name: "Sam", roles: ["staff"] });
    tick(31_000);
    assert.deepEqual(await d.startSignIn("(202) 555-0102", IP, START), { ok: true });
    assert.deepEqual(codes.sent, [STAFF]);
    assert.deepEqual(await d.checkSignIn(STAFF, "000000", IP), { ok: false, error: "invalid_code" });
    const r = await d.checkSignIn(STAFF, "424242", IP);
    assert.ok(r.ok);
    assert.deepEqual(r.principal.roles, ["staff"]);
  });

  test("rejects a malformed number", async () => {
    const { d } = setup();
    assert.deepEqual(await d.startSignIn("12345", IP, START), { ok: false, error: "invalid_phone" });
  });

  test("one code per number per 30 seconds", async () => {
    const { d, tick } = setup();
    assert.ok((await d.startSignIn(ADMIN, IP, START)).ok);
    assert.deepEqual(await d.startSignIn(ADMIN, IP, START), { ok: false, error: "rate_limited" });
    tick(31_000);
    assert.ok((await d.startSignIn(ADMIN, IP, START)).ok);
  });

  test("limits wrong guesses per number", async () => {
    const { d } = setup();
    for (let i = 0; i < 10; i++) assert.equal((await d.checkSignIn(ADMIN, "000000", IP)).ok, false);
    assert.deepEqual(await d.checkSignIn(ADMIN, "123456", IP), { ok: false, error: "rate_limited" });
  });

  test("stops texting at the daily cap, with the same answer for everyone", async () => {
    const codes = recordingProvider("424242");
    const { d, tick } = setup({ codes, limits: { textsPerDay: 1 } });
    const admin = await d.checkSignIn(ADMIN, "424242", IP);
    assert.ok(admin.ok);
    await d.addPerson(admin.principal, { phone: STAFF, name: "Sam", roles: ["staff"] });
    assert.ok((await d.startSignIn(STAFF, IP, START)).ok);
    tick(31_000);
    assert.deepEqual(await d.startSignIn(STAFF, IP, START), { ok: false, error: "unavailable" });
    assert.deepEqual(await d.startSignIn(STRANGER, IP, START), { ok: false, error: "unavailable" });
    assert.deepEqual(codes.sent, [STAFF]);
  });

  test("logs mask phone numbers", async () => {
    const { d, events } = setup();
    await d.startSignIn(STRANGER, IP, START);
    assert.ok(!JSON.stringify(events).includes("5550199"));
    assert.ok(JSON.stringify(events).includes("…0199"));
  });
});

describe("sessions", () => {
  test("a session survives regular use and ends after 30 idle days", async () => {
    const { d, tick } = setup();
    const { session } = await signIn(d, ADMIN, tick);
    for (let i = 0; i < 10; i++) {
      tick(20 * DAY);
      assert.ok(await d.session(session.id), `still signed in after ${(i + 1) * 20} days of use`);
    }
    tick(31 * DAY);
    assert.equal(await d.session(session.id), null);
  });

  test("a person signs in again after a year, however often they use it", async () => {
    const { d, tick } = setup();
    const { session } = await signIn(d, ADMIN, tick);
    for (let i = 0; i < 18; i++) {
      tick(20 * DAY);
      assert.ok(await d.session(session.id));
    }
    tick(10 * DAY); // 370 days
    assert.equal(await d.session(session.id), null);
  });

  test("renewal is written at most hourly and tells the app to refresh the cookie", async () => {
    const { d, tick } = setup();
    const { session } = await signIn(d, ADMIN, tick);
    assert.equal((await d.session(session.id))?.renewed, undefined);
    tick(2 * 3600_000);
    assert.equal((await d.session(session.id))?.renewed?.maxAgeS, 30 * 86400);
  });

  test("signing out ends that session only", async () => {
    const { d, tick } = setup();
    const a = await signIn(d, ADMIN, tick);
    const b = await signIn(d, ADMIN, tick);
    await d.signOut(a.session.id);
    assert.equal(await d.session(a.session.id), null);
    assert.ok(await d.session(b.session.id));
  });

  test("roles are read fresh on every request", async () => {
    const t = await withOwnerAndStaff();
    const { session } = await signIn(t.d, STAFF, t.tick);
    await t.d.updateMember(t.admin, t.staffId, { roles: ["owner"] });
    assert.deepEqual((await t.d.session(session.id))?.principal.roles, ["owner"]);
  });

  test("unknown and oversized session ids are refused", async () => {
    const { d } = setup();
    assert.equal(await d.session(undefined), null);
    assert.equal(await d.session("nope"), null);
    assert.equal(await d.session("x".repeat(500)), null);
  });
});

describe("team", () => {
  test("an owner manages staff but can't grant rights they don't hold", async () => {
    const t = await withOwnerAndStaff();
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    await t.d.updateMember(owner, t.staffId, { name: "Samantha" });
    await assert.rejects(t.d.addPerson(owner, { phone: STRANGER, name: "X", roles: ["admin"] }), { code: "invalid" });
    const d2 = createDoorman({
      store: t.store,
      codes: fixedCode("123456"),
      testSignIn: true,
      roles: { ...ROLES, auditor: ["audit.read"] },
      admins: [ADMIN],
      now: () => t.clock.now,
    });
    await assert.rejects(d2.addPerson(owner, { phone: STRANGER, name: "X", roles: ["auditor"] }), { code: "forbidden" });
  });

  test("an owner can't change or remove the admin or themselves", async () => {
    const t = await withOwnerAndStaff();
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    await assert.rejects(t.d.removeMember(owner, t.admin.id), { code: "forbidden" });
    await assert.rejects(t.d.removeMember(owner, owner.id), { code: "forbidden" });
    const team = await t.d.listTeam(owner);
    assert.deepEqual(
      team.map((m) => [m.name, m.editable]),
      [
        ["Admin", false],
        ["Olive Owner", false],
        ["Sam Staff", true],
      ],
    );
    assert.equal(team.find((m) => m.name === "Sam Staff")?.phone, "…0102");
  });

  test("people change their own name, admins included, and keep their roles", async () => {
    const t = await withOwnerAndStaff();
    const admin = await t.d.updateProfile(t.admin, { name: "  Dana Admin " });
    assert.equal(admin.name, "Dana Admin");
    assert.deepEqual(admin.roles, ["admin"]);
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    assert.equal((await t.d.updateProfile(staff, { name: "Sam" })).name, "Sam");
    assert.deepEqual(
      (await t.d.listTeam(t.admin)).map((m) => m.name),
      ["Dana Admin", "Olive Owner", "Sam"],
    );
    assert.deepEqual(
      t.events.filter((e) => e.event === "profile.changed").map((e) => e.data),
      [
        { by: t.admin.id, principal: t.admin.id, fromName: "Admin", name: "Dana Admin" },
        { by: staff.id, principal: staff.id, fromName: "Sam Staff", name: "Sam" },
      ],
    );
    // Signing in again keeps the name.
    assert.equal((await signIn(t.d, ADMIN, t.tick)).principal.name, "Dana Admin");
  });

  test("a profile name is checked like a member's, and only people have one to change", async () => {
    const t = await withOwnerAndStaff();
    for (const name of ["", "   ", "x".repeat(61), "a\nb", "Jos\u00e9", "Sam\u200b", "\u0405am", "Sam\u202enimda", "\u{1f600}"]) {
      await assert.rejects(t.d.updateProfile(t.admin, { name }), { code: "invalid" });
    }
    await assert.rejects(t.d.updateProfile(null, { name: "X" }), { code: "forbidden" });
    const { principal } = await t.d.createTestPrincipal({ name: "CI", roles: ["staff"] });
    await assert.rejects(t.d.updateProfile(principal, { name: "Root" }), { code: "forbidden" });
    const pair = await t.d.startPairing(IP);
    await t.d.approvePairing(t.admin, pair.code, { name: "Tablet", roles: ["tablet"] });
    const device = await t.d.pairingStatus(pair.code, pair.token);
    assert.ok(device.status === "approved");
    await assert.rejects(t.d.updateProfile(device.principal, { name: "Root" }), { code: "forbidden" });
  });

  test("a removed admin can't change their name, even with a principal loaded before the removal", async () => {
    const t = await withOwnerAndStaff();
    const later = setup({ store: t.store, admins: [], now: () => t.clock.now });
    await assert.rejects(later.d.updateProfile(t.admin, { name: "Dana" }), { code: "not_found" });
    assert.equal((await t.store.get("PRINCIPAL", t.admin.id))?.name, "Admin");
    assert.equal(later.events.filter((e) => e.event === "profile.changed").length, 0);
  });

  test("staff can't see or manage the team", async () => {
    const t = await withOwnerAndStaff();
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    await assert.rejects(t.d.listTeam(staff), DoormanError);
    await assert.rejects(t.d.listTeam(null), { code: "forbidden" });
  });

  test("a number can be on the team once", async () => {
    const t = await withOwnerAndStaff();
    await assert.rejects(t.d.addPerson(t.admin, { phone: STAFF, name: "Again", roles: ["staff"] }), { code: "conflict" });
    await assert.rejects(t.d.addPerson(t.admin, { phone: ADMIN, name: "Again", roles: ["staff"] }), { code: "conflict" });
  });

  test("removing someone ends their sessions at once, and they get no more texts", async () => {
    const t = await withOwnerAndStaff();
    const { session } = await signIn(t.d, STAFF, t.tick);
    await t.d.removeMember(t.admin, t.staffId);
    assert.equal(await t.d.session(session.id), null);
    t.tick(31_000);
    assert.deepEqual(await t.d.checkSignIn(STAFF, "123456", IP), { ok: false, error: "invalid_code" });
  });

  test("sign out everywhere ends every existing session but not later ones", async () => {
    const t = await withOwnerAndStaff();
    const a = await signIn(t.d, STAFF, t.tick);
    const b = await signIn(t.d, STAFF, t.tick);
    t.tick(1);
    await t.d.signOutEverywhere(t.admin, t.staffId);
    assert.equal(await t.d.session(a.session.id), null);
    assert.equal(await t.d.session(b.session.id), null);
    t.tick(1);
    const c = await signIn(t.d, STAFF, t.tick);
    assert.ok(await t.d.session(c.session.id));
  });

  test("names are checked", async () => {
    const t = await withOwnerAndStaff();
    await assert.rejects(t.d.addPerson(t.admin, { phone: STRANGER, name: " ", roles: ["staff"] }), { code: "invalid" });
    await assert.rejects(t.d.addPerson(t.admin, { phone: STRANGER, name: "a\u0007b", roles: ["staff"] }), { code: "invalid" });
  });
});

describe("device pairing", () => {
  test("a manager approves a device, which gets its own long-lived session", async () => {
    const t = await withOwnerAndStaff();
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    const pair = await t.d.startPairing(IP);
    assert.match(pair.code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    assert.deepEqual(await t.d.pairingStatus(pair.code, pair.token), { status: "pending" });
    await t.d.approvePairing(owner, pair.code.toLowerCase(), { name: "Shop tablet", roles: ["tablet"] });
    const s = await t.d.pairingStatus(pair.code, pair.token);
    assert.equal(s.status, "approved");
    if (s.status !== "approved") return;
    assert.equal(s.principal.kind, "device");
    assert.deepEqual(await t.d.pairingStatus(pair.code, pair.token), { status: "expired" }); // one session only
    // used weekly, never signed out (devices have no one-year limit)
    for (let i = 0; i < 60; i++) {
      t.tick(7 * DAY);
      assert.ok(await t.d.session(s.session.id), `week ${i + 1}`);
    }
  });

  test("the code alone isn't enough to collect the session", async () => {
    const t = await withOwnerAndStaff();
    const pair = await t.d.startPairing(IP);
    await t.d.approvePairing(t.admin, pair.code, { name: "Tablet", roles: ["tablet"] });
    assert.deepEqual(await t.d.pairingStatus(pair.code, "guessed"), { status: "expired" });
  });

  test("codes expire after ten minutes", async () => {
    const t = await withOwnerAndStaff();
    const pair = await t.d.startPairing(IP);
    t.tick(601_000);
    await assert.rejects(t.d.approvePairing(t.admin, pair.code, { name: "Tablet", roles: ["tablet"] }), { code: "not_found" });
  });

  test("doorman.pair lets any role pair devices, and nothing else on the team", async () => {
    const roles = { ...ROLES, staff: ["doorman.pair", "hot.press"] };
    const t = await withOwnerAndStaff({ roles });
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    const pair = await t.d.startPairing(IP);
    // Only with roles they could grant.
    await assert.rejects(t.d.approvePairing(staff, pair.code, { name: "Tablet", roles: ["owner"] }), { code: "forbidden" });
    const device = await t.d.approvePairing(staff, pair.code, { name: "Tablet", roles: ["tablet"] });
    assert.equal((await t.d.pairingStatus(pair.code, pair.token)).status, "approved");
    const no = { code: "forbidden" };
    await assert.rejects(t.d.listTeam(staff), no);
    await assert.rejects(t.d.addPerson(staff, { phone: STRANGER, name: "New", roles: ["tablet"] }), no);
    await assert.rejects(t.d.updateMember(staff, device.id, { name: "Mine" }), no);
    await assert.rejects(t.d.signOutEverywhere(staff, device.id), no);
    await assert.rejects(t.d.removeMember(staff, device.id), no);
  });

  test("doorman.team includes doorman.pair, so its holders can grant a role that pairs", async () => {
    const roles = { ...ROLES, staff: ["doorman.pair", "hot.press"] };
    const t = await withOwnerAndStaff({ roles });
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    assert.ok(!ROLES.owner.includes("doorman.pair"));
    assert.ok(t.d.can(owner, "doorman.pair"));
    const staff = (await t.d.listTeam(owner)).find((m) => m.roles.includes("staff"));
    assert.ok(staff?.editable, "a role that pairs doesn't outrank the team's manager");
    await t.d.addPerson(owner, { phone: STRANGER, name: "New", roles: ["staff"] });
  });

  /** Staff and the owner can both pair. `approve` approves a new code; `pairAs` also collects the session. */
  async function withPairers() {
    const roles = { ...ROLES, staff: ["doorman.pair", "hot.press"], kiosk: ["doorman.pair"] };
    const t = await withOwnerAndStaff({ roles });
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    const approve = async (actor: typeof staff, input: { name: string; roles?: string[]; replace?: boolean }) => {
      const pair = await t.d.startPairing(`192.0.2.${++ip}`);
      const device = await t.d.approvePairing(actor, pair.code, { roles: ["tablet"], ...input });
      return { device, collect: () => t.d.pairingStatus(pair.code, pair.token) };
    };
    let ip = 10;
    const pairAs = async (actor: typeof staff, input: { name: string; roles?: string[]; replace?: boolean }) => {
      const { device, collect } = await approve(actor, input);
      const s = await collect();
      if (s.status !== "approved") throw new Error(s.status);
      return { device, principal: s.principal, session: s.session.id };
    };
    const names = async () => (await t.d.listTeam(t.admin)).filter((m) => m.kind === "device").map((m) => m.name);
    return { ...t, staff, owner, approve, pairAs, names };
  }
  const taken = { code: "conflict", message: "that name is already on the team" };

  test("only a team manager can give a device a role that pairs", async () => {
    const t = await withPairers();
    await assert.rejects(t.approve(t.staff, { name: "Mine", roles: ["staff"] }), { code: "forbidden" });
    await assert.rejects(t.approve(t.staff, { name: "Mine", roles: ["tablet", "kiosk"] }), { code: "forbidden" });
    const kiosk = await t.pairAs(t.owner, { name: "Kiosk", roles: ["kiosk"] });
    await assert.rejects(t.approve(kiosk.principal, { name: "Next", roles: ["kiosk"] }), { code: "forbidden" });
  });

  test("the team list says who paired each device", async () => {
    const t = await withPairers();
    const { device } = await t.pairAs(t.staff, { name: "Tablet" });
    assert.equal(device.pairedBy, t.staffId);
    const team = await t.d.listTeam(t.owner);
    assert.equal(team.find((m) => m.id === device.id)?.pairedBy, t.staffId);
    assert.ok(team.filter((m) => m.kind === "person").every((m) => !("pairedBy" in m)));
  });

  test("removing a member removes the devices they paired only when asked", async () => {
    const t = await withPairers();
    const a = await t.pairAs(t.staff, { name: "A" });
    await t.d.removeMember(t.owner, t.staffId);
    assert.ok(await t.d.session(a.session));

    const sam = await t.d.addPerson(t.owner, { phone: STAFF, name: "Sam", roles: ["staff"] });
    const again = (await signIn(t.d, STAFF, t.tick)).principal;
    const b = await t.pairAs(again, { name: "B" });
    const kept = await t.pairAs(t.owner, { name: "C" });
    await t.d.removeMember(t.owner, sam.id, { devices: true });
    assert.equal(await t.d.session(b.session), null);
    assert.ok(await t.d.session(kept.session));
    assert.deepEqual(await t.names(), ["A", "C"]);
  });

  test("removing with devices also removes the ones those devices paired", async () => {
    const t = await withPairers();
    const kiosk = await t.pairAs(t.owner, { name: "Kiosk", roles: ["kiosk", "tablet"] });
    const next = await t.pairAs(kiosk.principal, { name: "Next" });
    // The owner paired the kiosk, which paired "Next". Another owner removes the first, and with them both devices.
    await t.d.addPerson(t.admin, { phone: STRANGER, name: "Lee", roles: ["owner"] });
    const lee = (await signIn(t.d, STRANGER, t.tick)).principal;
    await t.d.removeMember(lee, t.owner.id, { devices: true });
    assert.deepEqual(await t.names(), []);
    assert.equal(await t.d.session(next.session), null);
  });

  test("a member stays if one of their devices can't be removed", async () => {
    const t = await withOwnerAndStaff({ roles: { ...ROLES, staff: ["doorman.pair", "hot.press"], till: ["till.open"] } });
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    const owner = (await signIn(t.d, OWNER, t.tick)).principal;
    const pair = await t.d.startPairing(IP);
    const device = await t.d.approvePairing(staff, pair.code, { name: "Till", roles: ["tablet"] });
    await t.d.updateMember(t.admin, device.id, { roles: ["till"] }); // a permission the owner lacks
    await assert.rejects(t.d.removeMember(owner, t.staffId, { devices: true }), { code: "forbidden", message: /Till/ });
    const ids = (await t.d.listTeam(t.admin)).map((m) => m.id);
    assert.ok(ids.includes(t.staffId) && ids.includes(device.id));
  });

  test("an approval nobody collects frees its name: at once for its approver, for all when the code expires", async () => {
    const t = await withPairers();
    const lost = await t.approve(t.staff, { name: "Kitchen" });
    const found = await t.approve(t.staff, { name: "kitchen" });
    assert.deepEqual(await lost.collect(), { status: "expired" });
    assert.equal((await found.collect()).status, "approved");
    assert.deepEqual(await t.names(), ["kitchen"]);

    await t.approve(t.owner, { name: "Bar" });
    await assert.rejects(t.approve(t.staff, { name: "Bar", replace: true }), taken); // the owner's, not theirs
    t.tick(601_000);
    assert.deepEqual(await t.names(), ["kitchen"]); // a collected device outlives its code
    await t.pairAs(t.staff, { name: "Bar" });
  });

  test("replacing a paired device needs replace: true, and that you paired it or manage the team", async () => {
    const t = await withPairers();
    const first = await t.pairAs(t.staff, { name: "Kitchen" });
    await assert.rejects(t.approve(t.staff, { name: "Kitchen" }), taken);
    assert.ok(await t.d.session(first.session));
    const second = await t.pairAs(t.staff, { name: "Kitchen", replace: true });
    assert.equal(await t.d.session(first.session), null);
    const event = t.events.filter((e) => e.event === "team.device_paired").at(-1);
    assert.deepEqual(event?.data.replaced, [first.device.id]);

    const third = await t.pairAs(t.owner, { name: "Kitchen", replace: true });
    assert.equal(await t.d.session(second.session), null);
    await assert.rejects(t.approve(t.staff, { name: "Kitchen", replace: true }), taken);
    await assert.rejects(t.approve(t.owner, { name: "Sam Staff", replace: true }), taken); // never a person
    assert.ok(await t.d.session(third.session));
  });

  test("a pairer can't replace their device once it has permissions they lack", async () => {
    const t = await withPairers();
    const { device, session } = await t.pairAs(t.staff, { name: "Kitchen" });
    await t.d.updateMember(t.admin, device.id, { roles: ["owner"] });
    await assert.rejects(t.approve(t.staff, { name: "Kitchen", replace: true }), taken);
    assert.ok(await t.d.session(session));
  });

  test("staff without doorman.pair can't pair devices", async () => {
    const t = await withOwnerAndStaff();
    const staff = (await signIn(t.d, STAFF, t.tick)).principal;
    const pair = await t.d.startPairing(IP);
    await assert.rejects(t.d.approvePairing(staff, pair.code, { name: "Tablet", roles: ["tablet"] }), { code: "forbidden" });
  });
});

describe("test principals", () => {
  test("an API key signs in as the test principal until it's removed", async () => {
    const t = await withOwnerAndStaff();
    const { principal, key } = await t.d.createTestPrincipal({ name: "CI", roles: ["staff"] });
    assert.match(key, /^doorman_test_/);
    assert.equal((await t.d.apiKey(key))?.id, principal.id);
    assert.equal(await t.d.apiKey("doorman_test_wrong"), null);
    await t.d.removeMember(t.admin, principal.id);
    assert.equal(await t.d.apiKey(key), null);
  });

  test("don't exist without testSignIn", async () => {
    const store = new MemoryStore();
    const d = createDoorman({ store, codes: recordingProvider(), consent: CONSENT, roles: ROLES });
    await assert.rejects(d.createTestPrincipal({ name: "CI", roles: ["staff"] }), { code: "forbidden" });
    // even a key planted in the table is ignored
    const dev = createDoorman({ store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES });
    const { key } = await dev.createTestPrincipal({ name: "CI", roles: ["staff"] });
    assert.equal(await d.apiKey(key), null);
  });
});

test("sign-in answers take the same minimum time for strangers and the team", async () => {
  const { d } = setup({ minSignInMs: 150 });
  for (const phone of [STRANGER, ADMIN]) {
    const t0 = performance.now();
    await d.startSignIn(phone, IP, START);
    assert.ok(performance.now() - t0 >= 145, phone);
  }
});
