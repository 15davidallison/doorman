import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, fixedCode, type Item, MemoryStore, type Store } from "../src/index.ts";
import { ADMIN, IP, OWNER, ROLES, recordingProvider, STAFF, START, STRANGER, setup, signIn } from "./helpers.ts";

const OTHER_IP = "198.51.100.7";

describe("phone links and partial failures", () => {
  for (const failing of ["PHONE", "PRINCIPAL"]) {
    test(`a failed ${failing} write while adding someone leaves nobody locked out`, async () => {
      const t = setup();
      const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
      // The store fails the next write of this kind, as if the process died between the two saves.
      const put = t.store.put.bind(t.store);
      let failNext = true;
      t.store.put = async (item: Item, opts?: { ifAbsent?: boolean }) => {
        if (item.pk === failing && failNext) {
          failNext = false;
          throw new Error("simulated outage");
        }
        return put(item, opts);
      };
      await assert.rejects(t.d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] }), /simulated outage/);
      // Adding them again works, and they can sign in.
      await t.d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
      assert.deepEqual((await signIn(t.d, STAFF, t.tick)).principal.roles, ["staff"]);
    });
  }

  test("a phone link to a principal that's gone doesn't block the number", async () => {
    const t = setup();
    const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
    await t.store.put({ pk: "PHONE", sk: STAFF, principalId: "gone" });
    t.tick(31_000);
    assert.deepEqual(await t.d.checkSignIn(STAFF, "123456", IP), { ok: false, error: "invalid_code" });
    await t.d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
    assert.ok((await signIn(t.d, STAFF, t.tick)).principal);
  });
});

describe("rate limits", () => {
  test("someone else's code requests don't use up a member's", async () => {
    const codes = recordingProvider("424242");
    const t = setup({ codes, admins: [ADMIN, STAFF] });
    for (let i = 0; i < 6; i++) {
      await t.d.startSignIn(STAFF, OTHER_IP, START);
      t.tick(31_000);
    }
    assert.deepEqual(await t.d.startSignIn(STAFF, OTHER_IP, START), { ok: false, error: "rate_limited" });
    const before = codes.sent.length;
    assert.ok((await t.d.startSignIn(STAFF, IP, START)).ok);
    assert.equal(codes.sent.length, before + 1);
  });

  test("junk guesses from other addresses don't stop a member's real code", async () => {
    const codes = recordingProvider("424242");
    const t = setup({ codes, admins: [ADMIN, STAFF] });
    for (let i = 0; i < 30; i++) await t.d.checkSignIn(STAFF, i % 2 ? "abc" : "000000", `198.51.100.${i}`);
    assert.ok((await t.d.checkSignIn(STAFF, "424242", IP)).ok);
  });

  test("admin, member and stranger numbers get the same answers at the per-number limit", async () => {
    const t = setup({ codes: recordingProvider(), limits: { codesPerNumberPerDay: 2 } });
    const admin = await t.d.checkSignIn(ADMIN, "424242", IP); // no text needed
    assert.ok(admin.ok);
    await t.d.addPerson(admin.principal, { phone: STAFF, name: "Sam", roles: ["staff"] });
    t.tick(86_400_000); // a fresh day for every number
    for (const phone of [ADMIN, STAFF, STRANGER]) {
      const answers = [];
      for (let i = 0; i < 3; i++) answers.push(await t.d.startSignIn(phone, `198.51.100.${i + 10}`, START));
      assert.deepEqual(answers, [{ ok: true }, { ok: true }, { ok: false, error: "rate_limited" }], phone);
    }
  });

  test("admin, member and stranger numbers get the same answers at the daily text cap", async () => {
    const codes = recordingProvider();
    const t = setup({ codes, limits: { textsPerDay: 1 } });
    const admin = await t.d.checkSignIn(ADMIN, "424242", IP); // no text needed
    assert.ok(admin.ok);
    await t.d.addPerson(admin.principal, { phone: STAFF, name: "Sam", roles: ["staff"] });
    assert.ok((await t.d.startSignIn(OWNER, IP, START)).ok); // a stranger: nothing sent
    await t.d.addPerson(admin.principal, { phone: OWNER, name: "Olive", roles: ["owner"] });
    t.tick(31_000);
    assert.ok((await t.d.startSignIn(OWNER, IP, START)).ok); // uses the day's only text
    for (const phone of [ADMIN, STAFF, STRANGER]) {
      assert.deepEqual(await t.d.startSignIn(phone, OTHER_IP, START), { ok: false, error: "unavailable" }, phone);
    }
    assert.deepEqual(codes.sent, [OWNER]);
  });

  test("parallel requests can't exceed the daily text cap", async () => {
    const codes = recordingProvider("424242");
    const t = setup({ codes, limits: { textsPerDay: 2 } });
    const admin = await t.d.checkSignIn(ADMIN, "424242", IP);
    assert.ok(admin.ok);
    const members = ["+12025550111", "+12025550112", "+12025550113", "+12025550114", "+12025550115"];
    for (const [i, phone] of members.entries()) await t.d.addPerson(admin.principal, { phone, name: `M${i}`, roles: ["staff"] });
    await Promise.all(members.map((phone, i) => t.d.startSignIn(phone, `192.0.2.${10 + i}`, START)));
    assert.equal(codes.sent.length, 2);
  });

  test("a failed send doesn't use up the cap", async () => {
    const codes = recordingProvider();
    let down = true;
    const flaky = {
      ...codes,
      async send(phone: string) {
        if (down) throw new (await import("../src/index.ts")).CodeProviderError("unavailable", "refused", true);
        return codes.send(phone);
      },
    };
    const t = setup({ codes: flaky, limits: { textsPerDay: 1 } });
    assert.deepEqual(await t.d.startSignIn(ADMIN, IP, START), { ok: true }); // the same answer as for a stranger
    down = false;
    t.tick(31_000);
    assert.ok((await t.d.startSignIn(ADMIN, IP, START)).ok);
    assert.deepEqual(codes.sent, [ADMIN]);
  });
});

describe("pairing races", () => {
  async function pairing() {
    const t = setup();
    const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
    const owner = await t.d.addPerson(admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const ownerP = (await signIn(t.d, OWNER, t.tick)).principal;
    assert.equal(ownerP.id, owner.id);
    const pair = await t.d.startPairing(IP);
    return { ...t, admin, owner: ownerP, pair };
  }

  test("two managers approving the same code create one device", async () => {
    const t = await pairing();
    const results = await Promise.allSettled([
      t.d.approvePairing(t.admin, t.pair.code, { name: "Tablet A", roles: ["tablet"] }),
      t.d.approvePairing(t.owner, t.pair.code, { name: "Tablet B", roles: ["tablet"] }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const devices = (await t.d.listTeam(t.admin)).filter((m) => m.kind === "device");
    assert.equal(devices.length, 1);
  });

  test("one approval gives one session, however many polls arrive together", async () => {
    const t = await pairing();
    await t.d.approvePairing(t.owner, t.pair.code, { name: "Tablet", roles: ["tablet"] });
    const polls = await Promise.all([1, 2, 3].map(() => t.d.pairingStatus(t.pair.code, t.pair.token)));
    assert.deepEqual(polls.map((p) => p.status).sort(), ["approved", "expired", "expired"]);
  });
});

describe("admins from configuration", () => {
  test("removing a number from admins ends its sessions and sign-in, and frees the number", async () => {
    const store = new MemoryStore();
    const base = { store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES, minSignInMs: 0 };
    const before = createDoorman({ ...base, admins: [ADMIN, OWNER] });
    const first = await before.checkSignIn(ADMIN, "123456", IP);
    assert.ok(first.ok);
    const { session } = first;
    const after = createDoorman({ ...base, admins: [OWNER] });
    assert.equal(await after.session(session.id), null);
    assert.deepEqual(await after.checkSignIn(ADMIN, "123456", OTHER_IP), { ok: false, error: "invalid_code" });
    const owner = await after.checkSignIn(OWNER, "123456", IP);
    assert.ok(owner.ok);
    assert.ok(!(await after.listTeam(owner.principal)).some((m) => m.phone === "…0100"));
    // The number can now be added as an ordinary member.
    await after.addPerson(owner.principal, { phone: ADMIN, name: "Former admin", roles: ["staff"] });
    const back = await after.checkSignIn(ADMIN, "123456", "203.0.113.9");
    assert.ok(back.ok && back.principal.roles.join() === "staff");
  });
});

describe("updates", () => {
  test("an update with nothing to change is a 400, not a store error", async () => {
    const t = setup();
    const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
    const staff = await t.d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
    await assert.rejects(t.d.updateMember(admin, staff.id, {}), { code: "invalid", status: 400 });
  });

  test("both stores refuse an empty update", async () => {
    const s: Store = new MemoryStore();
    await s.put({ pk: "A", sk: "1" });
    await assert.rejects(s.update("A", "1", {}), /no fields/);
  });
});

test("putting a number back in admins doesn't bring back sessions from before its removal", async () => {
  let clock = Date.UTC(2030, 0, 1);
  const now = () => clock;
  const store = new MemoryStore(now);
  const base = { store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES, minSignInMs: 0, now };
  const first = await createDoorman({ ...base, admins: [ADMIN] }).checkSignIn(ADMIN, "123456", IP);
  clock += 1000;
  assert.ok(first.ok);
  const removed = createDoorman({ ...base, admins: [] });
  assert.equal(await removed.session(first.session.id), null); // used while removed
  clock += 1000;
  const again = createDoorman({ ...base, admins: [ADMIN] });
  assert.equal(await again.session(first.session.id), null);
  const fresh = await again.checkSignIn(ADMIN, "123456", OTHER_IP);
  assert.ok(fresh.ok && (await again.session(fresh.session.id)));
});

test("a removed admin's idle session stays ended when the number is added back", async () => {
  let clock = Date.UTC(2030, 0, 1);
  const now = () => clock;
  const store = new MemoryStore(now);
  const base = { store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES, minSignInMs: 0, now };
  const first = await createDoorman({ ...base, admins: [ADMIN, OWNER] }).checkSignIn(ADMIN, "123456", IP);
  assert.ok(first.ok);
  clock += 1000;
  // Deployed without the number. Its session isn't used, but the app handles some other request.
  const removed = createDoorman({ ...base, admins: [OWNER] });
  assert.ok((await removed.checkSignIn(OWNER, "123456", IP)).ok);
  clock += 1000;
  const again = createDoorman({ ...base, admins: [ADMIN, OWNER] });
  assert.equal(await again.session(first.session.id), null);
  // Removed, added back and removed again: sessions from in between end too.
  const second = await again.checkSignIn(ADMIN, "123456", OTHER_IP);
  assert.ok(second.ok);
  clock += 1000;
  const removedAgain = createDoorman({ ...base, admins: [OWNER] });
  assert.ok((await removedAgain.checkSignIn(OWNER, "123456", "203.0.113.5")).ok);
  clock += 1000;
  assert.equal(await createDoorman({ ...base, admins: [ADMIN, OWNER] }).session(second.session.id), null);
});

test("a revoked admin seen again after a missed sync gets a fresh sign-out", async () => {
  let clock = Date.UTC(2030, 0, 1);
  const now = () => clock;
  const store = new MemoryStore(now);
  const base = { store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES, minSignInMs: 0, now };
  const first = await createDoorman({ ...base, admins: [ADMIN, OWNER] }).checkSignIn(ADMIN, "123456", IP);
  assert.ok(first.ok);
  clock += 1000;
  assert.equal(await createDoorman({ ...base, admins: [OWNER] }).session(first.session.id), null);
  clock += 1000;
  const second = await createDoorman({ ...base, admins: [ADMIN, OWNER] }).checkSignIn(ADMIN, "123456", OTHER_IP);
  assert.ok(second.ok);
  clock += 1000;
  // The recorded list loses the number without a removal being recorded (a sync that never ran or was overwritten).
  await store.put({ pk: "SETTINGS", sk: "admins", phones: [OWNER] });
  assert.equal(await createDoorman({ ...base, admins: [OWNER] }).session(second.session.id), null);
  clock += 1000;
  assert.equal(await createDoorman({ ...base, admins: [ADMIN, OWNER] }).session(second.session.id), null);
});

describe("session settings", () => {
  test("setting only idleDays keeps the one-year limit", async () => {
    const t = setup({ sessions: { person: { idleDays: 400 } } });
    const { session } = await signIn(t.d, ADMIN, t.tick);
    t.tick(366 * 86400_000);
    assert.equal(await t.d.session(session.id), null);
  });
  test("refuses zero, negative or missing values", () => {
    assert.throws(() => setup({ sessions: { person: { idleDays: 0 } } }), /idleDays/);
    assert.throws(() => setup({ sessions: { device: { idleDays: -1 } } }), /idleDays/);
    assert.throws(() => setup({ sessions: { person: { idleDays: 30, maxDays: 0 } } }), /maxDays/);
  });
});
