import assert from "node:assert/strict";
import { it } from "node:test";
import { Hono } from "hono";
import { createDoorman, fixedCode, MemoryStore } from "../src/index.ts";
import { type DoormanEnv, doormanHono } from "../src/hono.ts";

// The README's "Checking permissions" example, run as written.
it("README: gates GET /api/report on api.read", async () => {
  const doorman = createDoorman({
    store: new MemoryStore(),
    codes: fixedCode("123456"),
    testSignIn: true,
    roles: {
      viewer: ["api.read"],
      editor: ["api.read", "api.write"],
    },
    admins: [],
  });
  const auth = doormanHono(doorman, { origin: "https://app.example.com", ip: () => "203.0.113.10" });

  const app = new Hono<DoormanEnv>();
  app.route("/api/auth", auth.routes);
  app.use("/api/*", auth.authenticate);

  app.get("/api/report", auth.requirePermission("api.read"), (c) => {
    const principal = c.get("principal");
    return c.json({ rows: [], viewer: principal?.name });
  });

  app.get("/api/summary", (c) => {
    const principal = c.get("principal");
    const summary: { total: number; cost?: number } = { total: 3 };
    if (doorman.can(principal, "cost.view")) summary.cost = 12.5;
    return c.json(summary);
  });

  const { key } = await doorman.createTestPrincipal({ name: "Report runner", roles: ["viewer"] });
  const as = (k?: string) => (k ? { headers: { authorization: `Bearer ${k}` } } : {});
  assert.equal((await app.request("/api/report")).status, 401);
  const ok = await app.request("/api/report", as(key));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { rows: [], viewer: "Report runner" });
  assert.deepEqual(await (await app.request("/api/summary", as(key))).json(), { total: 3 });
  const { key: none } = await doorman.createTestPrincipal({ name: "No access", roles: [] });
  assert.equal((await app.request("/api/report", as(none))).status, 403);
});
