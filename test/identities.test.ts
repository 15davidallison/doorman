import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, DoormanError, fixedCode } from "../src/index.ts";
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

  test("a manager links and unlinks identities on members they can change", async () => {
    const { d, admin, tick } = await withAdmin();
    const owner = await d.addPerson(admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const staff = await d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
    const ownerP = (await signIn(d, OWNER, tick)).principal;

    const m = await d.addIdentity(ownerP, staff.id, "github:42");
    assert.deepEqual(m.identities, ["github:42"]);
    assert.ok((await d.signInWith("github", "42")).ok);

    await rejects(d.addIdentity(ownerP, owner.id, "github:43"), "forbidden"); // themselves: use linkIdentity
    await rejects(d.addIdentity(ownerP, admin.id, "github:43"), "forbidden"); // an admin
    await rejects(d.addIdentity(ownerP, staff.id, "nope"), "invalid");

    const after = await d.removeIdentity(ownerP, staff.id, "github:42");
    assert.deepEqual(after.identities, []);
    assert.deepEqual(await d.signInWith("github", "42"), { ok: false, error: "unknown_identity" });
    await rejects(d.removeIdentity(ownerP, staff.id, "github:42"), "not_found");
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
    await rejects(d.addIdentity(admin, device.id, "github:30"), "invalid");
    await d.addPerson(admin, { identities: ["github:31"], name: "Ida", roles: ["staff"] });
    const team = await d.listTeam(admin);
    assert.deepEqual(team.find((t) => t.name === "Ida")?.identities, ["github:31"]);
    assert.deepEqual(team.find((t) => t.name === "Tablet")?.identities, []);
  });
});
