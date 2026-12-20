import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, DoormanError, fixedCode, type Principal } from "../src/index.ts";
import { ADMIN, IP, OWNER, ROLES, STAFF, setup, signIn } from "./helpers.ts";

const rejects = (p: Promise<unknown>, code: DoormanError["code"]) =>
  assert.rejects(p, (e) => e instanceof DoormanError && e.code === code);

async function withAdmin(over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
  return { ...t, admin };
}

describe("linked identities: sign-in", () => {
  test("a person added with only an identity signs in with it", async () => {
    const { d, admin, events } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:1001"], name: "Gita", roles: ["staff"] });
    assert.deepEqual(m.identities, ["github:1001"]);
    assert.equal(m.phone, undefined);

    const r = await d.signInWith("github", "1001");
    assert.ok(r.ok);
    assert.equal(r.principal.id, m.id);
    assert.deepEqual(r.principal.roles, ["staff"]);
    assert.deepEqual((await d.session(r.session.id))?.principal.identities, ["github:1001"]);
    assert.ok(events.some((e) => e.event === "signin.ok" && e.data.via === "github"));
  });

  test("an unknown identity is refused and creates nothing", async () => {
    const { d, store, events } = await withAdmin();
    const before = (await store.query("PRINCIPAL")).length;
    assert.deepEqual(await d.signInWith("github", "999"), { ok: false, error: "unknown_identity" });
    assert.deepEqual(await d.signInWith("Not A Provider", "1"), { ok: false, error: "unknown_identity" });
    assert.deepEqual(await d.signInWith("github", "has space"), { ok: false, error: "unknown_identity" });
    assert.equal((await store.query("PRINCIPAL")).length, before);
    assert.equal((await store.query("SESSION")).length, 1); // the admin's
    assert.ok(events.some((e) => e.event === "signin.unknown_identity"));
  });

  test("phone and identity lead to the same principal", async () => {
    const { d, admin, tick } = await withAdmin();
    const m = await d.addPerson(admin, { phone: STAFF, identities: ["github:1002"], name: "Sam", roles: ["staff"] });
    const byPhone = await signIn(d, STAFF, tick);
    const byGithub = await d.signInWith("github", "1002");
    assert.ok(byGithub.ok);
    assert.equal(byPhone.principal.id, m.id);
    assert.equal(byGithub.principal.id, m.id);
  });

  test("a configured admin links their own identity, which stops working when they're removed from admins", async () => {
    const t = await withAdmin();
    await t.d.linkIdentity(t.admin, "github", "1");
    const r = await t.d.signInWith("github", "1");
    assert.ok(r.ok);
    assert.deepEqual(r.principal.roles, ["admin"]);

    // The same table after a redeploy with the admin's number taken out of configuration.
    const d2 = createDoorman({ store: t.store, codes: fixedCode("123456"), testSignIn: true, roles: ROLES, admins: [], now: () => t.clock.now, log: () => {}, minSignInMs: 0 });
    assert.deepEqual(await d2.signInWith("github", "1"), { ok: false, error: "unknown_identity" });
  });

  test("linkIdentity needs a signed-in person and an identity nobody else holds", async () => {
    const { d, admin } = await withAdmin();
    await d.addPerson(admin, { identities: ["github:7"], name: "Gus", roles: ["staff"] });
    await rejects(d.linkIdentity(null, "github", "8"), "forbidden");
    await rejects(d.linkIdentity(admin, "github", "7"), "conflict");
    await rejects(d.linkIdentity(admin, "GitHub!", "8"), "invalid");
    await d.linkIdentity(admin, "github", "8");
    await d.linkIdentity(admin, "github", "8"); // already linked: no change
    const r = await d.signInWith("github", "8");
    assert.ok(r.ok && r.principal.id === admin.id);
  });
});

describe("linked identities: team", () => {
  test("adding needs a phone or an identity, and valid identities", async () => {
    const { d, admin } = await withAdmin();
    await rejects(d.addPerson(admin, { name: "Nobody", roles: ["staff"] }), "invalid");
    await rejects(d.addPerson(admin, { identities: ["octocat"], name: "Bad", roles: ["staff"] }), "invalid");
    await rejects(d.addPerson(admin, { identities: ["github:"], name: "Bad", roles: ["staff"] }), "invalid");
  });

  test("an identity already on the team is refused, and the attempt leaves nothing behind", async () => {
    const { d, admin, store, tick } = await withAdmin();
    await d.addPerson(admin, { identities: ["github:5"], name: "First", roles: ["staff"] });
    const before = (await store.query("PRINCIPAL")).length;
    await rejects(d.addPerson(admin, { phone: OWNER, identities: ["github:5"], name: "Second", roles: ["staff"] }), "conflict");
    assert.equal((await store.query("PRINCIPAL")).length, before);
    assert.equal(await store.get("PHONE", OWNER), undefined, "the phone link was undone");
    // The number is still free to use.
    await d.addPerson(admin, { phone: OWNER, name: "Second", roles: ["staff"] });
    assert.ok((await signIn(d, OWNER, tick)).ok);
  });

  test("a manager can't link an identity to an existing member, so they can't sign in as them", async () => {
    const { d, admin, tick } = await withAdmin();
    await d.addPerson(admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const staff = await d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
    const owner = (await signIn(d, OWNER, tick)).principal;
    assert.equal("addIdentity" in d, false);
    // linkIdentity only ever links to the caller themselves.
    await d.linkIdentity(owner, "github", "42");
    const r = await d.signInWith("github", "42");
    assert.ok(r.ok);
    assert.equal(r.principal.id, owner.id);
    assert.notEqual(r.principal.id, staff.id);
  });

  test("a manager unlinks identities on members they can change", async () => {
    const { d, admin, tick } = await withAdmin();
    await d.addPerson(admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const staff = await d.addPerson(admin, { phone: STAFF, identities: ["github:42"], name: "Sam", roles: ["staff"] });
    const owner = (await signIn(d, OWNER, tick)).principal;
    await rejects(d.removeIdentity(owner, admin.id, "github:1"), "forbidden"); // an admin
    const after = await d.removeIdentity(owner, staff.id, "github:42");
    assert.deepEqual(after.identities, []);
    assert.deepEqual(await d.signInWith("github", "42"), { ok: false, error: "unknown_identity" });
    await rejects(d.removeIdentity(owner, staff.id, "github:42"), "not_found");
  });

  test("someone can unlink their own identity, but not their only way in", async () => {
    const { d, admin } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:10", "gitlab:10"], name: "Gil", roles: ["staff"] });
    const r = await d.signInWith("github", "10");
    assert.ok(r.ok);
    await d.removeIdentity(r.principal, m.id, "gitlab:10");
    await rejects(d.removeIdentity(r.principal, m.id, "github:10"), "conflict");
  });

  test("removing a member frees their identities", async () => {
    const { d, admin } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:20"], name: "Old", roles: ["staff"] });
    const r = await d.signInWith("github", "20");
    assert.ok(r.ok);
    await d.removeMember(admin, m.id);
    assert.equal(await d.session(r.session.id), null);
    assert.deepEqual(await d.signInWith("github", "20"), { ok: false, error: "unknown_identity" });
    await d.addPerson(admin, { identities: ["github:20"], name: "New", roles: ["staff"] });
    assert.ok((await d.signInWith("github", "20")).ok);
  });

  test("devices can't have identities; the team list shows them for people", async () => {
    const { d, admin } = await withAdmin();
    const { code } = await d.startPairing(IP);
    const device = await d.approvePairing(admin, code, { name: "Tablet", roles: ["tablet"] });
    const deviceP = { id: device.id, kind: "device" as const, name: "Tablet", roles: ["tablet"], permissions: ["hot.press"] };
    await rejects(d.linkIdentity(deviceP, "github", "30"), "invalid");
    await d.addPerson(admin, { identities: ["github:31"], name: "Ida", roles: ["staff"] });
    const team = await d.listTeam(admin);
    assert.deepEqual(team.find((t) => t.name === "Ida")?.identities, ["github:31"]);
    assert.deepEqual(team.find((t) => t.name === "Tablet")?.identities, []);
  });
});

describe("linked identities: concurrent changes", () => {
  test("two links at once both end up listed, and both can be removed", async () => {
    const { d, admin } = await withAdmin();
    await Promise.all([d.linkIdentity(admin, "github", "1"), d.linkIdentity(admin, "gitlab", "1")]);
    const me = (await d.listTeam(admin)).find((m) => m.id === admin.id);
    assert.deepEqual(me?.identities, ["github:1", "gitlab:1"]);
    await d.removeIdentity(admin, admin.id, "github:1");
    await d.removeIdentity(admin, admin.id, "gitlab:1");
    assert.deepEqual(await d.signInWith("gitlab", "1"), { ok: false, error: "unknown_identity" });
  });

  test("two removes at once can't take away someone's last way in", async () => {
    const { d, admin } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:10", "gitlab:10"], name: "Gil", roles: ["staff"] });
    const results = await Promise.allSettled([
      d.removeIdentity(admin, m.id, "github:10"),
      d.removeIdentity(admin, m.id, "gitlab:10"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.ok(failed.reason instanceof DoormanError && failed.reason.code === "conflict");
    const left = (await d.listTeam(admin)).find((t) => t.id === m.id)?.identities ?? [];
    assert.equal(left.length, 1);
    assert.ok((await d.signInWith(left[0].split(":")[0], "10")).ok, "the remaining identity still signs them in");
  });

  test("a link left out of the list by an unfinished change can still be removed", async () => {
    const { d, admin, store } = await withAdmin();
    await d.linkIdentity(admin, "github", "5");
    // As if a remove stopped after updating the list, before deleting the link.
    await store.update("PRINCIPAL", admin.id, { identities: [] });
    assert.ok((await d.signInWith("github", "5")).ok);
    await d.removeIdentity(admin, admin.id, "github:5");
    assert.deepEqual(await d.signInWith("github", "5"), { ok: false, error: "unknown_identity" });
  });

  /** Every listed identity signs the person in: the rule the "only way in" check relies on. */
  async function assertListedSignIn(d: ReturnType<typeof setup>["d"], admin: Principal, id: string) {
    const listed = (await d.listTeam(admin)).find((m) => m.id === id)?.identities ?? [];
    for (const i of listed) {
      const [provider, subject] = i.split(":");
      const r = await d.signInWith(provider, subject);
      assert.ok(r.ok && r.principal.id === id, `${i} is listed and signs them in`);
    }
    return listed;
  }

  test("a re-link landing between a remove's list write and its unlink keeps the identity working", async () => {
    const { d, admin, store } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:1", "gitlab:1"], name: "Gil", roles: ["staff"] });
    const gil = await d.signInWith("gitlab", "1");
    assert.ok(gil.ok);
    const realDelete = store.delete.bind(store);
    store.delete = async (pk, sk, cond) => {
      if (pk === "IDENTITY" && sk === "github:1") {
        store.delete = realDelete;
        await d.linkIdentity(gil.principal, "github", "1"); // runs whole, after the list write, before the unlink
      }
      return realDelete(pk, sk, cond);
    };
    await d.removeIdentity(gil.principal, m.id, "github:1");
    const listed = await assertListedSignIn(d, admin, m.id);
    assert.deepEqual(listed, ["github:1", "gitlab:1"]); // as if removed, then linked again
    // So removing the other one leaves a way in that works.
    await d.removeIdentity(gil.principal, m.id, "gitlab:1");
    assert.ok((await d.signInWith("github", "1")).ok);
  });

  test("an unlink landing between a re-link's check and its list write keeps the identity working", async () => {
    const { d, admin, store } = await withAdmin();
    const m = await d.addPerson(admin, { identities: ["github:1", "gitlab:1"], name: "Gil", roles: ["staff"] });
    const gil = await d.signInWith("gitlab", "1");
    assert.ok(gil.ok);
    const realDelete = store.delete.bind(store);
    const realUpdate = store.update.bind(store);
    let linking: Promise<void> | undefined;
    let reachedWrite!: () => void;
    let openGate!: () => void;
    const atWrite = new Promise<void>((r) => (reachedWrite = r));
    const gate = new Promise<void>((r) => (openGate = r));
    // The remove has written the list; before it deletes the item, the link starts, sees the item as its own, and
    // is held just before writing the list.
    store.delete = async (pk, sk, cond) => {
      if (pk === "IDENTITY" && sk === "github:1") {
        store.delete = realDelete;
        store.update = async (upk, usk, fields, ucond) => {
          if (upk === "PRINCIPAL" && "identities" in fields) {
            store.update = realUpdate;
            reachedWrite();
            await gate;
          }
          return realUpdate(upk, usk, fields, ucond);
        };
        linking = d.linkIdentity(gil.principal, "github", "1");
        await atWrite;
      }
      return realDelete(pk, sk, cond);
    };
    await d.removeIdentity(gil.principal, m.id, "github:1"); // unlinks; its own check still sees [gitlab:1]
    openGate();
    await linking; // writes [github:1, gitlab:1], then its check finds the item gone and writes it again
    assert.deepEqual(await assertListedSignIn(d, admin, m.id), ["github:1", "gitlab:1"]);
  });
});

describe("linked identities: unlinking signs the person out", () => {
  test("a session started with an unlinked identity ends at once, and so do their other sessions", async () => {
    const { d, admin, tick } = await withAdmin();
    const m = await d.addPerson(admin, { phone: STAFF, identities: ["github:66"], name: "Sam", roles: ["staff"] });
    const byGithub = await d.signInWith("github", "66"); // say, someone who took over that GitHub account
    assert.ok(byGithub.ok);
    const byPhone = await signIn(d, STAFF, tick);
    await d.removeIdentity(admin, m.id, "github:66");
    assert.equal(await d.session(byGithub.session.id), null);
    assert.equal(await d.session(byPhone.session.id), null);
    // Signing in again by phone works.
    assert.ok(await d.session((await signIn(d, STAFF, tick)).session.id));
  });

  test("unlinking your own identity signs you out too", async () => {
    const { d, admin } = await withAdmin();
    await d.addPerson(admin, { identities: ["github:67", "gitlab:67"], name: "Gil", roles: ["staff"] });
    const r = await d.signInWith("gitlab", "67");
    assert.ok(r.ok);
    await d.removeIdentity(r.principal, r.principal.id, "github:67");
    assert.equal(await d.session(r.session.id), null);
  });

  test("a sign-in racing the unlink doesn't keep a session", async () => {
    const { d, admin, store } = await withAdmin();
    const m = await d.addPerson(admin, { phone: STAFF, identities: ["github:68"], name: "Sam", roles: ["staff"] });
    const realPut = store.put.bind(store);
    // The unlink (and its sign-out) lands after the sign-in looked the identity up, before its session is written.
    store.put = async (item, opts) => {
      if (item.pk === "SESSION") {
        store.put = realPut;
        await d.removeIdentity(admin, m.id, "github:68");
      }
      return realPut(item, opts);
    };
    assert.deepEqual(await d.signInWith("github", "68"), { ok: false, error: "unknown_identity" });
    assert.equal((await store.query("SESSION")).filter((s) => s.principalId === m.id).length, 0);
  });
});

