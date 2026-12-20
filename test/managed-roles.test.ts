import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorman, DoormanError, fixedCode, type Principal } from "../src/index.ts";
import { ADMIN, OWNER, ROLES, STAFF, setup, signIn } from "./helpers.ts";

const CATALOG = {
  "menu.edit": "Change the menu",
  "hours.edit": "Change opening hours",
  "hot.press": "Turn on the hot light",
};

const THIRD = "+12025550103";

/** A managed-roles doorman with an admin signed in. */
async function managed() {
  const t = setup({ permissions: CATALOG });
  const admin = (await signIn(t.d, ADMIN, t.tick)).principal;
  return { ...t, admin };
}

/** The same table read by a fresh process, as after a deploy or a cold start. */
function restart(t: ReturnType<typeof setup>, over: Parameters<typeof createDoorman>[0] | object = {}) {
  return createDoorman({
    store: t.store,
    codes: fixedCode("123456"),
    testSignIn: true,
    roles: ROLES,
    admins: [ADMIN],
    permissions: CATALOG,
    log: () => {},
    now: () => t.clock.now,
    minSignInMs: 0,
    ...over,
  });
}

const rejects = (p: Promise<unknown>, code: DoormanError["code"]) =>
  assert.rejects(p, (e) => e instanceof DoormanError && e.code === code);

/** The principal as the next request sees it. */
async function reload(d: ReturnType<typeof setup>["d"], phone: string, tick: (ms: number) => void) {
  return (await signIn(d, phone, tick)).principal;
}

describe("managed roles: configuration", () => {
  test("a seed role may hold only catalog permissions or *", () => {
    assert.throws(() => setup({ permissions: CATALOG, roles: { cook: ["oven.use"] } }), /oven\.use.*catalog/);
    assert.doesNotThrow(() => setup({ permissions: CATALOG, roles: { boss: ["*"] } }));
  });
  test("catalog entries need a well-formed name and a description", () => {
    assert.throws(() => setup({ permissions: { "bad name": "x" } }), /permission "bad name"/);
    assert.throws(() => setup({ permissions: { "menu.edit": "" } }), /description/);
    assert.throws(() => setup({ permissions: { "*": "everything" } }), /permission "\*"/);
  });
  test("doorman.team and doorman.roles are in every catalog", () => {
    const { d } = setup({ permissions: CATALOG });
    assert.ok(d.managedRoles);
    assert.ok(d.catalog["doorman.team"]);
    assert.ok(d.catalog["doorman.roles"]);
    assert.equal(d.catalog["menu.edit"], "Change the menu");
  });
  test("without a catalog, roles are fixed and the roles API isn't there", async () => {
    const { d, tick } = setup();
    const admin = (await signIn(d, ADMIN, tick)).principal;
    assert.equal(d.managedRoles, false);
    await rejects(d.listRoles(admin), "not_found");
    await rejects(d.createRole(admin, { name: "x", permissions: [] }), "not_found");
  });
});

describe("managed roles: seeds", () => {
  test("seeds are written to the table and listed with the catalog", async () => {
    const { d, admin, store } = await managed();
    const { roles, catalog } = await d.listRoles(admin);
    assert.deepEqual(
      roles.map((r) => r.name),
      ["owner", "staff", "tablet"],
    );
    assert.deepEqual(roles.find((r) => r.name === "staff")?.permissions, ["hot.press", "menu.edit"]);
    assert.ok(roles.every((r) => r.editable && r.members === 0));
    assert.equal(catalog["hours.edit"], "Change opening hours");
    assert.equal((await store.query("ROLE")).length, 3);
  });

  test("a seed changed in code doesn't overwrite the table's copy", async () => {
    const t = await managed();
    await t.d.updateRole(t.admin, "staff", { permissions: ["menu.edit"] });
    const d2 = restart(t, { roles: { ...ROLES, staff: ["hot.press", "menu.edit", "hours.edit"] } });
    const { roles } = await d2.listRoles(t.admin);
    assert.deepEqual(roles.find((r) => r.name === "staff")?.permissions, ["menu.edit"]);
  });

  test("a deleted seed stays deleted after a restart; a new seed is added", async () => {
    const t = await managed();
    await t.d.deleteRole(t.admin, "tablet");
    const d2 = restart(t, { roles: { ...ROLES, baker: ["menu.edit"] } });
    const names = (await d2.listRoles(t.admin)).roles.map((r) => r.name);
    assert.deepEqual(names, ["baker", "owner", "staff"]);
  });

  test("removing a permission from the catalog revokes it everywhere", async () => {
    const t = await managed();
    await t.d.addPerson(t.admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const { "hours.edit": _, ...smaller } = CATALOG;
    const d2 = restart(t, { permissions: smaller, roles: {} });
    const owner = await reload(d2, OWNER, t.tick);
    assert.deepEqual(owner.permissions, ["doorman.team", "hot.press", "menu.edit"]);
  });
});

describe("managed roles: changes", () => {
  test("a new role can be granted, and a change to it applies on the holder's next request", async () => {
    const { d, admin, tick } = await managed();
    const role = await d.createRole(admin, { name: "read-only", permissions: ["menu.edit"] });
    assert.deepEqual(role, { name: "read-only", permissions: ["menu.edit"], members: 0, editable: true });
    await d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["read-only"] });
    const { session } = await signIn(d, STAFF, tick);
    assert.deepEqual((await d.session(session.id))?.principal.permissions, ["menu.edit"]);

    await d.updateRole(admin, "read-only", { permissions: ["hot.press", "menu.edit"] });
    assert.deepEqual((await d.session(session.id))?.principal.permissions, ["hot.press", "menu.edit"]);
    assert.equal((await d.listRoles(admin)).roles.find((r) => r.name === "read-only")?.members, 1);
  });

  test("names, permissions and duplicates are checked", async () => {
    const { d, admin } = await managed();
    await rejects(d.createRole(admin, { name: "admin", permissions: [] }), "invalid");
    await rejects(d.createRole(admin, { name: "Has Spaces", permissions: [] }), "invalid");
    await rejects(d.createRole(admin, { name: "cook", permissions: ["oven.use"] }), "invalid");
    await rejects(d.createRole(admin, { name: "owner", permissions: [] }), "conflict");
    await rejects(d.updateRole(admin, "admin", { permissions: [] }), "not_found");
    await rejects(d.updateRole(admin, "nobody", { permissions: [] }), "not_found");
    await rejects(d.deleteRole(admin, "admin"), "not_found");
  });

  test("a role held by anyone can't be deleted", async () => {
    const { d, admin } = await managed();
    const staff = await d.addPerson(admin, { phone: STAFF, name: "Sam", roles: ["staff"] });
    await rejects(d.deleteRole(admin, "staff"), "conflict");
    await d.removeMember(admin, staff.id);
    await d.deleteRole(admin, "staff");
    assert.ok(!(await d.listRoles(admin)).roles.some((r) => r.name === "staff"));
  });

  test("a role changed since it was read isn't overwritten", async () => {
    const { d, admin, store } = await managed();
    const realGet = store.get.bind(store);
    // Another manager's edit lands between this edit's read and its write.
    store.get = async (pk, sk) => {
      const i = await realGet(pk, sk);
      if (pk === "ROLE") {
        store.get = realGet;
        await store.update("ROLE", sk, { permissions: ["menu.edit"], rev: "theirs" });
      }
      return i;
    };
    await rejects(d.updateRole(admin, "staff", { permissions: ["hot.press"] }), "conflict");
    assert.deepEqual((await realGet("ROLE", "staff"))?.permissions, ["menu.edit"]);
  });
});

describe("managed roles: you can only grant what you hold", () => {
  /** A manager who may edit roles and the team, and edit the menu, but not hours. */
  async function withManager() {
    const t = await managed();
    await t.d.createRole(t.admin, { name: "manager", permissions: ["doorman.roles", "doorman.team", "menu.edit"] });
    await t.d.addPerson(t.admin, { phone: OWNER, name: "Mo", roles: ["manager"] });
    const manager = await reload(t.d, OWNER, t.tick);
    return { ...t, manager };
  }

  test("creating needs every permission in the role", async () => {
    const { d, manager } = await withManager();
    await d.createRole(manager, { name: "menu", permissions: ["menu.edit"] });
    await rejects(d.createRole(manager, { name: "hours", permissions: ["hours.edit"] }), "forbidden");
    await rejects(d.createRole(manager, { name: "all", permissions: ["*"] }), "forbidden");
  });

  test("changing needs every permission in the old and the new definition", async () => {
    const { d, manager } = await withManager();
    await rejects(d.updateRole(manager, "owner", { permissions: ["menu.edit"] }), "forbidden"); // old has hours.edit
    await rejects(d.updateRole(manager, "staff", { permissions: ["hours.edit"] }), "forbidden"); // new has it
    await rejects(d.updateRole(manager, "staff", { permissions: ["menu.edit"] }), "forbidden"); // old has hot.press
    await d.createRole(manager, { name: "menu", permissions: ["menu.edit"] });
    await d.updateRole(manager, "menu", { permissions: ["doorman.team", "menu.edit"] });
  });

  test("deleting needs every permission in the role; the list says what's editable", async () => {
    const { d, manager } = await withManager();
    await rejects(d.deleteRole(manager, "owner"), "forbidden");
    const editable = Object.fromEntries((await d.listRoles(manager)).roles.map((r) => [r.name, r.editable]));
    assert.deepEqual(editable, { manager: true, owner: false, staff: false, tablet: false });
  });

  test("doorman.team alone can list roles (to offer them) but not change them", async () => {
    const { d, admin, tick } = await managed();
    await d.addPerson(admin, { phone: OWNER, name: "Olive", roles: ["owner"] });
    const owner = await reload(d, OWNER, tick);
    const { roles } = await d.listRoles(owner);
    assert.ok(roles.every((r) => !r.editable));
    await rejects(d.createRole(owner, { name: "x", permissions: [] }), "forbidden");
    await d.addPerson(admin, { phone: THIRD, name: "Tess", roles: ["tablet"] });
    const plain = await reload(d, THIRD, tick);
    await rejects(d.listRoles(plain), "forbidden");
    await rejects(d.listRoles(null), "forbidden");
  });

  test("team grants use the table's roles", async () => {
    const { d, admin, tick } = await managed();
    await d.createRole(admin, { name: "greeter", permissions: [] });
    const m = await d.addPerson(admin, { phone: STAFF, name: "Gail", roles: ["greeter"] });
    assert.deepEqual(m.roles, ["greeter"]);
    await d.deleteRole(admin, "tablet");
    await rejects(d.updateMember(admin, m.id, { roles: ["tablet"] }), "invalid");
    const p: Principal = (await signIn(d, STAFF, tick)).principal;
    assert.deepEqual(p.roles, ["greeter"]);
  });
});
