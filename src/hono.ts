import { timingSafeEqual } from "node:crypto";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { type Doorman, DoormanError, type Principal, publicPrincipal, type Session } from "./doorman.ts";

export type DoormanEnv = { Variables: { principal: Principal | null } };

export interface DoormanHonoOptions {
  /** The app's public origin, e.g. "https://app.example.com". State-changing requests from anywhere else are refused. */
  origin: string;
  /** Extra allowed origins, e.g. "http://localhost:5173". Only with `testSignIn`. */
  devOrigins?: string[];
  /** Set false only for local development over plain http. Only with `testSignIn`. */
  secureCookie?: boolean;
  /**
   * The caller's IP address, for rate limits, from a source the client can't forge: see `cloudFrontViewerIp`.
   * Requests for which it returns undefined are refused.
   */
  ip: (c: Context) => string | undefined;
}

/** Where `cloudFrontViewerIp` may trust CloudFront-Viewer-Address from. */
export type CloudFrontTrust =
  /** A custom origin header your distribution adds, with a random value of at least 32 characters. */
  | { originSecret: { header: string; value: string } }
  /** Only if the function can't be reached except through your distribution (e.g. a function URL with IAM auth and OAC). */
  | { reachableOnlyThroughCloudFront: true };

/**
 * The caller's address from CloudFront-Viewer-Address ("ip:port"), which CloudFront sets from the connection. IPv6
 * addresses are grouped by their /64 network, so one network shares one rate-limit key.
 */
export function cloudFrontViewerIp(trust: CloudFrontTrust) {
  let expected: Buffer | undefined;
  let header = "";
  if ("originSecret" in trust) {
    if (!trust.originSecret?.header || typeof trust.originSecret.value !== "string" || trust.originSecret.value.length < 32) {
      throw new Error("cloudFrontViewerIp: originSecret needs a header name and a value of at least 32 characters");
    }
    expected = Buffer.from(trust.originSecret.value);
    header = trust.originSecret.header;
  } else if (trust?.reachableOnlyThroughCloudFront !== true) {
    throw new Error("cloudFrontViewerIp: pass originSecret, or reachableOnlyThroughCloudFront: true");
  }
  return (c: Context): string | undefined => {
    if (expected) {
      const got = Buffer.from(c.req.header(header) ?? "");
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return undefined;
    }
    return viewerKey(c.req.header("cloudfront-viewer-address"));
  };
}

/** "ip:port" → a rate-limit key: the IPv4 address, or the IPv6 /64 prefix. Undefined if it isn't one. */
export function viewerKey(h: string | undefined): string | undefined {
  if (!h) return undefined;
  const cut = h.lastIndexOf(":");
  if (cut <= 0 || !/^\d{1,5}$/.test(h.slice(cut + 1))) return undefined;
  const addr = h.slice(0, cut);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) return addr.split(".").every((o) => Number(o) <= 255) ? addr : undefined;
  if (!addr.includes(":")) return undefined;
  const v4 = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (v4) return viewerKey(`${v4[1]}:0`);
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - left.length - right.length;
  if ((halves.length === 2 && fill < 1) || (halves.length === 1 && fill !== 0)) return undefined;
  const groups = [...left, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...right];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

const STATUS = { invalid_phone: 400, invalid_code: 400, rate_limited: 429, unavailable: 503, consent_required: 409 } as const;

export function doormanHono(d: Doorman, opts: DoormanHonoOptions) {
  if (typeof opts.ip !== "function") throw new Error("doormanHono: an ip function is required");
  const secure = !d.testSignIn || opts.secureCookie !== false;
  // __Host- cookies can't be set by other subdomains; browsers accept the prefix only on Secure cookies.
  const cookie = secure ? "__Host-doorman_session" : "doorman_session";
  const pairCookie = secure ? "__Host-doorman_pair" : "doorman_pair";
  const origins = new Set([opts.origin, ...(d.testSignIn ? (opts.devOrigins ?? []) : [])]);
  const ip = (c: Context) => opts.ip(c);
  const noIp = (c: Context) => c.json({ error: "bad_request" }, 400);

  const setSession = (c: Context, s: Session) =>
    setCookie(c, cookie, s.id, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: s.maxAgeS });

  /** Refuses state-changing requests whose Origin isn't the app's own. Use it on your own routes too. */
  const sameOrigin: MiddlewareHandler = async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") {
      if (!origins.has(c.req.header("origin") ?? "")) return c.json({ error: "forbidden" }, 403);
    }
    await next();
  };

  /**
   * Sets `c.var.principal` from the session cookie (renewing it when due) or, with `testSignIn`, a test API key in
   * `Authorization: Bearer`. Null when signed out. Roles are read fresh on every request.
   */
  const authenticate: MiddlewareHandler<DoormanEnv> = async (c, next) => {
    const bearer = c.req.header("authorization")?.match(/^Bearer (\S+)$/)?.[1];
    let principal: Principal | null = null;
    if (bearer) {
      principal = await d.apiKey(bearer);
    } else {
      const s = await d.session(getCookie(c, cookie));
      if (s?.renewed) setSession(c, s.renewed);
      principal = s?.principal ?? null;
    }
    c.set("principal", principal);
    await next();
  };

  /** 401 when signed out, 403 without the permission. Use after `authenticate`. */
  const requirePermission =
    (perm: string): MiddlewareHandler<DoormanEnv> =>
    async (c, next) => {
      const p = c.get("principal");
      if (!p) return c.json({ error: "signed_out" }, 401);
      if (!d.can(p, perm)) return c.json({ error: "forbidden" }, 403);
      await next();
    };

  /** 401 when signed out. Use after `authenticate`. */
  const requireSignedIn: MiddlewareHandler<DoormanEnv> = async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "signed_out" }, 401);
    await next();
  };

  const body = async (c: Context) => {
    const b = await c.req.json().catch(() => ({}));
    return (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

  /** The routes, to mount under a path of your choice: `app.route("/api/auth", auth.routes)`. */
  const routes = new Hono<DoormanEnv>();
  routes.use("*", sameOrigin);
  routes.onError((err, c) => {
    if (err instanceof DoormanError) return c.json({ error: err.code, message: err.message }, err.status);
    throw err;
  });

  routes.post("/start", async (c) => {
    const addr = ip(c);
    if (!addr) return noIp(c);
    const b = await body(c);
    const r = await d.startSignIn(str(b.phone), addr, {
      consentVersion: typeof b.consentVersion === "string" ? b.consentVersion : undefined,
      userAgent: c.req.header("user-agent"),
      page: c.req.header("referer"), // same-origin requests send the page's URL; doorman keeps only origin and path
    });
    return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, STATUS[r.error]);
  });

  routes.post("/check", async (c) => {
    const addr = ip(c);
    if (!addr) return noIp(c);
    const b = await body(c);
    const r = await d.checkSignIn(str(b.phone), str(b.code), addr);
    if (!r.ok) return c.json({ error: r.error }, STATUS[r.error]);
    setSession(c, r.session);
    return c.json({ principal: publicPrincipal(r.principal) });
  });

  routes.post("/sign-out", async (c) => {
    await d.signOut(getCookie(c, cookie));
    deleteCookie(c, cookie, { path: "/", secure });
    return c.json({ ok: true });
  });

  routes.use("*", authenticate);

  routes.get("/me", requireSignedIn, (c) => c.json({ principal: publicPrincipal(c.get("principal") as Principal) }));
  routes.patch("/me", requireSignedIn, async (c) => {
    const b = await body(c);
    return c.json({ principal: publicPrincipal(await d.updateProfile(c.get("principal"), { name: str(b.name) })) });
  });

  routes.get("/team", async (c) => c.json({ team: await d.listTeam(c.get("principal")) }));
  routes.post("/team", async (c) => {
    const b = await body(c);
    const input = {
      phone: b.phone === undefined ? undefined : str(b.phone),
      identities: b.identities === undefined ? undefined : list(b.identities),
      name: str(b.name),
      roles: list(b.roles),
    };
    return c.json({ member: await d.addPerson(c.get("principal"), input) }, 201);
  });
  routes.patch("/team/:id", async (c) => {
    const b = await body(c);
    const input = { name: b.name === undefined ? undefined : str(b.name), roles: b.roles === undefined ? undefined : list(b.roles) };
    return c.json({ member: await d.updateMember(c.get("principal"), c.req.param("id"), input) });
  });
  routes.delete("/team/:id", async (c) => {
    // ?devices=true: the devices they paired too.
    await d.removeMember(c.get("principal"), c.req.param("id"), { devices: c.req.query("devices") === "true" });
    return c.json({ ok: true });
  });
  routes.post("/team/:id/sign-out", async (c) => {
    await d.signOutEverywhere(c.get("principal"), c.req.param("id"));
    return c.json({ ok: true });
  });
  routes.delete("/team/:id/identities/:identity", async (c) => {
    return c.json({ member: await d.removeIdentity(c.get("principal"), c.req.param("id"), c.req.param("identity")) });
  });

  // Managed roles: only with a permissions catalog.
  if (d.managedRoles) {
    routes.get("/roles", async (c) => c.json(await d.listRoles(c.get("principal"))));
    routes.post("/roles", async (c) => {
      const b = await body(c);
      const role = await d.createRole(c.get("principal"), { name: str(b.name), permissions: list(b.permissions) });
      return c.json({ role }, 201);
    });
    routes.patch("/roles/:name", async (c) => {
      const b = await body(c);
      return c.json({ role: await d.updateRole(c.get("principal"), c.req.param("name"), { permissions: list(b.permissions) }) });
    });
    routes.delete("/roles/:name", async (c) => {
      await d.deleteRole(c.get("principal"), c.req.param("name"));
      return c.json({ ok: true });
    });
  } else {
    const fixed = (c: Context) => c.json({ error: "not_found", message: "this app's roles are fixed in code" }, 404);
    routes.all("/roles", fixed);
    routes.all("/roles/*", fixed);
  }

  // Device side: get a code to show, then poll until a manager approves it.
  routes.post("/pair", async (c) => {
    const addr = ip(c);
    if (!addr) return noIp(c);
    const p = await d.startPairing(addr);
    setCookie(c, pairCookie, p.token, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: p.expiresInS });
    return c.json({ code: p.code, expiresInS: p.expiresInS });
  });
  routes.get("/pair/:code", async (c) => {
    const s = await d.pairingStatus(c.req.param("code"), getCookie(c, pairCookie) ?? "");
    if (s.status !== "approved") return c.json({ status: s.status });
    deleteCookie(c, pairCookie, { path: "/", secure });
    setSession(c, s.session);
    return c.json({ status: s.status, principal: publicPrincipal(s.principal) });
  });
  // The side of whoever pairs it.
  routes.post("/pair/:code/approve", async (c) => {
    const b = await body(c);
    const input = { name: str(b.name), roles: list(b.roles), replace: b.replace === true };
    const m = await d.approvePairing(c.get("principal"), c.req.param("code"), input);
    return c.json({ member: m }, 201);
  });

  /**
   * Sets the session cookie for a session your own route started, e.g. a GitHub OAuth callback that called
   * `doorman.signInWith("github", userId)`.
   */
  const startSession = (c: Context, s: Session) => setSession(c, s);

  return { routes, authenticate, requirePermission, requireSignedIn, sameOrigin, startSession };
}
