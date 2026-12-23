import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, fixedCode, MemoryStore } from "../src/index.ts";
import { ADMIN, CONSENT, IP, ROLES, recordingProvider, START, STRANGER, setup } from "./helpers.ts";

const MIN = 60_000;

/** A test stage with both providers: 123456 normally, 424242 (real) while real sign-in is on. */
function stage() {
  const real = recordingProvider("424242");
  const t = setup({ codes: real, testCodes: fixedCode("123456") });
  /** What deployment tooling does: sets the end time in the table. */
  const realSignInFor = (ms: number) => t.store.put({ pk: "SETTINGS", sk: "signin", realSignInUntil: t.clock.now + ms });
  return { ...t, real, realSignInFor };
}
const check = (t: ReturnType<typeof stage>, code: string) => t.d.checkSignIn(ADMIN, code, IP).then((r) => r.ok);

describe("testCodes", () => {
  test("the fixed code is used when there's no setting, and nothing is texted or recorded", async () => {
    const t = stage();
    assert.deepEqual(await t.d.startSignIn(ADMIN, IP, START), { ok: true });
    assert.deepEqual(t.real.sent, []);
    assert.deepEqual(await t.store.query(`CONSENT#${ADMIN}`), []);
    assert.equal(await check(t, "424242"), false);
    assert.equal(await check(t, "123456"), true);
  });

  test("until realSignInUntil, codes are real and the fixed code is refused", async () => {
    const t = stage();
    await t.realSignInFor(15 * MIN);
    assert.deepEqual(await t.d.startSignIn(ADMIN, IP, START), { ok: true });
    assert.deepEqual(t.real.sent, [ADMIN]);
    assert.equal((await t.store.query(`CONSENT#${ADMIN}`)).length, 1);
    assert.equal(await check(t, "123456"), false);
    assert.equal(await check(t, "424242"), true);
  });

  test("it ends by itself at that time, even within the cached read", async () => {
    const t = stage();
    await t.realSignInFor(15 * MIN);
    t.tick(15 * MIN - 1000);
    assert.equal(await check(t, "123456"), false);
    t.tick(1000);
    assert.equal(await check(t, "123456"), true);
    assert.equal(await check(t, "424242"), false);
  });

  test("a change in the table applies within 10 seconds", async () => {
    const t = stage();
    assert.equal(await check(t, "123456"), true);
    await t.realSignInFor(15 * MIN);
    t.tick(10_000);
    assert.equal(await check(t, "123456"), false);
    await t.store.put({ pk: "SETTINGS", sk: "signin", realSignInUntil: 0 });
    t.tick(10_000);
    assert.equal(await check(t, "123456"), true);
  });

  test("anything but a number is ignored, and other attributes don't matter", async () => {
    const t = stage();
    await t.store.put({ pk: "SETTINGS", sk: "signin", realSignInUntil: "2099-01-01", other: t.clock.now + MIN });
    assert.equal(await check(t, "123456"), true);
  });

  test("if the setting can't be read, sign-in fails instead of accepting the fixed code", async () => {
    class Failing extends MemoryStore {
      override async get(pk: string, sk: string) {
        if (pk === "SETTINGS" && sk === "signin") throw new Error("unreachable");
        return super.get(pk, sk);
      }
    }
    const { d } = setup({ store: new Failing(), codes: recordingProvider(), testCodes: fixedCode("123456"), now: Date.now });
    await assert.rejects(d.checkSignIn(ADMIN, "123456", IP), /unreachable/);
    // The same for a number that isn't on the team, so the failure says nothing about it.
    await assert.rejects(d.checkSignIn(STRANGER, "123456", IP), /unreachable/);
    await assert.rejects(d.startSignIn(STRANGER, IP, START), /unreachable/);
  });

  test("test API keys work whichever codes are in force", async () => {
    const t = stage();
    const { key } = await t.d.createTestPrincipal({ name: "Runner", roles: ["staff"] });
    await t.realSignInFor(15 * MIN);
    assert.equal((await t.d.apiKey(key))?.name, "Runner");
  });

  test("needs testSignIn, a real provider in codes and a fixed one in testCodes", () => {
    const base = { store: new MemoryStore(), roles: ROLES, consent: CONSENT };
    const real = recordingProvider();
    const fixed = fixedCode("123456");
    assert.throws(() => createDoorman({ ...base, codes: real, testCodes: fixed }), /testSignIn/);
    assert.throws(() => createDoorman({ ...base, codes: fixed, testCodes: fixed, testSignIn: true }), /testCodes must be/);
    assert.throws(() => createDoorman({ ...base, codes: real, testCodes: real, testSignIn: true }), /testCodes must be/);
    assert.throws(() => createDoorman({ ...base, consent: undefined, codes: real, testCodes: fixed, testSignIn: true }), /consent/);
  });

  test("without testCodes the setting does nothing", async () => {
    const t = setup();
    await t.store.put({ pk: "SETTINGS", sk: "signin", realSignInUntil: t.clock.now + 15 * MIN });
    assert.ok((await t.d.checkSignIn(ADMIN, "123456", IP)).ok);
  });
});
