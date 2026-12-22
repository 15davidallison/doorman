import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item } from "../src/store.ts";
import { ADMIN, IP, OWNER, STAFF, setup, signIn } from "./helpers.ts";

const taken = { code: "conflict", message: "that name is already on the team" };
const ADMIN2 = "+15555550177";

async function withSam(over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
  const sam = await t.d.addPerson(admin, { phone: STAFF, name: "Sam Lee", roles: ["staff"] });
  return { ...t, admin, sam };
}

const pair = async (t: Awaited<ReturnType<typeof withSam>>, name: string) =>
  t.d.approvePairing(t.admin, (await t.d.startPairing(IP)).code, { name, roles: ["tablet"] });

describe("unique names", () => {
  test("a taken name is refused everywhere one is set, whatever its case or spacing", async () => {
    const t = await withSam();
    const other = await t.d.addPerson(t.admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    for (const name of ["Sam Lee", "sam lee", " SAM   LEE "]) {
      await assert.rejects(t.d.addPerson(t.admin, { identities: ["github:1"], name, roles: ["staff"] }), taken);
      await assert.rejects(t.d.updateMember(t.admin, other.id, { name }), taken);
      await assert.rejects(t.d.updateProfile(t.admin, { name }), taken);
      await assert.rejects(t.d.createTestPrincipal({ name, roles: ["staff"] }), taken);
      await assert.rejects(pair(t, name), taken);
    }
    assert.deepEqual(
      (await t.d.listTeam(t.admin)).map((m) => m.name),
      ["Admin", "Olive", "Sam Lee"],
    );
    assert.deepEqual(await t.store.query("KEY"), [], "a refused test principal leaves no key");
  });

  test("devices and test principals hold their names too", async () => {
    const t = await withSam();
    await pair(t, "Tablet");
    await t.d.createTestPrincipal({ name: "CI", roles: ["staff"] });
    await assert.rejects(t.d.updateProfile(t.admin, { name: "tablet" }), taken);
    await assert.rejects(t.d.updateProfile(t.admin, { name: "ci" }), taken);
  });

  test("of two people taking a name at once, only one gets it", async () => {
    const t = await withSam();
    const sam = (await signIn(t.d, STAFF, t.tick)).principal;
    const r = await Promise.allSettled([
      t.d.updateProfile(t.admin, { name: "Alex" }),
      t.d.updateProfile(sam, { name: "alex" }),
      t.d.addPerson(t.admin, { phone: OWNER, name: "ALEX", roles: ["owner"] }),
    ]);
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal((await t.d.listTeam(t.admin)).filter((m) => m.name.toLowerCase() === "alex").length, 1);
    assert.deepEqual(await t.store.query("NAME"), [], "nothing stays reserved");
  });

  test("a name is free again after a rename or a removal, and its holder can change its case", async () => {
    const t = await withSam();
    await t.d.updateMember(t.admin, t.sam.id, { name: "SAM LEE" });
    await t.d.updateMember(t.admin, t.sam.id, { name: "Samuel" });
    const next = await t.d.addPerson(t.admin, { phone: OWNER, name: "Sam Lee", roles: ["owner"] });
    await t.d.removeMember(t.admin, next.id);
    assert.equal((await t.d.updateProfile(t.admin, { name: "Sam Lee" })).name, "Sam Lee");
  });

  test("a reservation left by a process that died expires", async () => {
    const t = await withSam();
    const del = t.store.delete.bind(t.store);
    t.store.delete = async (pk, sk, cond) => {
      if (pk === "NAME") throw new Error("simulated outage");
      return del(pk, sk, cond);
    };
    assert.equal((await t.d.updateProfile(t.admin, { name: "Dana" })).name, "Dana"); // the save itself worked
    t.store.delete = del;
    await t.d.updateProfile(t.admin, { name: "Dana Two" });
    await assert.rejects(t.d.updateMember(t.admin, t.sam.id, { name: "Dana" }), taken);
    t.tick(61_000);
    assert.equal((await t.d.updateMember(t.admin, t.sam.id, { name: "Dana" })).name, "Dana");
  });

  test("each new admin gets a name of their own, even when they first sign in together", async () => {
    const t = setup({ admins: [ADMIN, ADMIN2] });
    t.tick(31_000);
    await t.d.startSignIn(ADMIN, IP);
    await t.d.startSignIn(ADMIN2, IP);
    const rs = await Promise.all([ADMIN, ADMIN2].map((p) => t.d.checkSignIn(p, "123456", IP)));
    assert.deepEqual(rs.map((r) => r.ok && r.principal.name).sort(), ["Admin", "Admin 2"]);
  });

  test("a removed admin's name stays taken, except for the same person added as a member", async () => {
    const t = await withSam();
    await t.d.updateProfile(t.admin, { name: "Dana" });
    const later = setup({ store: t.store, admins: [ADMIN2], now: () => t.clock.now });
    const admin2 = (await signIn(later.d, ADMIN2, t.tick)).principal;
    await assert.rejects(later.d.updateProfile(admin2, { name: "Dana" }), taken);
    const dana = await later.d.addPerson(admin2, { phone: ADMIN, name: "Dana", roles: ["staff"] });
    assert.equal(dana.name, "Dana");
  });

  test("names saved by earlier releases stay until changed, and still count as taken", async () => {
    const t = await withSam();
    const old = (sk: string, name: string): Item => ({ pk: "PRINCIPAL", sk, kind: "person", name, roles: ["staff"], createdAt: 0 });
    await t.store.put(old("a", "Jos\u00e9"));
    await t.store.put(old("b", "Kim"));
    await t.store.put(old("c", "Kim"));
    // A form that sends the unchanged name along with new roles.
    assert.deepEqual((await t.d.updateMember(t.admin, "a", { name: "Jos\u00e9", roles: ["tablet"] })).roles, ["tablet"]);
    assert.deepEqual((await t.d.updateMember(t.admin, "b", { name: "Kim", roles: ["tablet"] })).roles, ["tablet"]);
    await assert.rejects(t.d.updateProfile(t.admin, { name: "Kim" }), taken);
    assert.equal((await t.d.updateMember(t.admin, "c", { name: "Kim Two" })).name, "Kim Two");
  });

  test("changing roles with the name unchanged doesn't undo a rename made meanwhile", async () => {
    const t = await withSam();
    const update = t.store.update.bind(t.store);
    t.store.update = async (pk, sk, fields, cond) => {
      if (fields.roles) await update("PRINCIPAL", t.sam.id, { name: "Samuel" }); // lands just before the roles
      return update(pk, sk, fields, cond);
    };
    const m = await t.d.updateMember(t.admin, t.sam.id, { name: "Sam Lee", roles: ["tablet"] });
    assert.deepEqual([m.name, m.roles], ["Samuel", ["tablet"]]);
  });

  test("adding and removing log the name", async () => {
    const t = await withSam();
    const tablet = await pair(t, "Tablet");
    const { principal: ci } = await t.d.createTestPrincipal({ name: "CI", roles: ["staff"] });
    await t.d.updateMember(t.admin, t.sam.id, { name: "Samuel" });
    await t.d.removeMember(t.admin, t.sam.id);
    const by = t.admin.id;
    const logged = (es: typeof t.events) =>
      es.filter((e) => e.event.startsWith("team.") && e.event !== "team.changed").map((e) => [e.event, e.data]);
    assert.deepEqual(logged(t.events), [
      ["team.admin_added", { principal: by, name: "Admin" }],
      ["team.added", { by, principal: t.sam.id, name: "Sam Lee", roles: ["staff"], providers: [] }],
      ["team.device_paired", { by, principal: tablet.id, name: "Tablet", roles: ["tablet"] }],
      ["team.test_created", { principal: ci.id, name: "CI" }],
      ["team.removed", { by, principal: t.sam.id, name: "Samuel" }],
    ]);
    // Signing in again adds nobody.
    await signIn(t.d, ADMIN, t.tick);
    assert.equal(t.events.filter((e) => e.event === "team.admin_added").length, 1);

    // Two processes, one after the other, without the admin's number: the removal is logged once.
    const later = [0, 1].map(() => setup({ store: t.store, admins: [], now: () => t.clock.now }));
    for (const l of later) await l.d.session("any").then(() => l.d.checkSignIn(ADMIN, "123456", IP));
    assert.deepEqual(logged(later.flatMap((l) => l.events)), [["team.admin_removed", { principal: by, name: "Admin" }]]);
  });

  test("renaming a member logs both names; changing only their roles logs neither", async () => {
    const t = await withSam();
    await t.d.updateMember(t.admin, t.sam.id, { name: "Samuel" });
    await t.d.updateMember(t.admin, t.sam.id, { name: "Samuel", roles: ["tablet"] });
    assert.deepEqual(
      t.events.filter((e) => e.event === "team.changed").map((e) => e.data),
      [
        { by: t.admin.id, principal: t.sam.id, fromName: "Sam Lee", name: "Samuel" },
        { by: t.admin.id, principal: t.sam.id, from: ["staff"], roles: ["tablet"] },
      ],
    );
    // Setting the name you already have changes nothing, so it isn't logged.
    await t.d.updateProfile(t.admin, { name: "Admin" });
    assert.equal(t.events.filter((e) => e.event === "profile.changed").length, 0);
  });
});
