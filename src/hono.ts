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

/**
 * The caller's address from CloudFront-Viewer-Address, which CloudFront sets from the connection. Trust it only for
 * requests that came through your distribution: pass `originSecret`, a custom origin header your distribution adds
 * and clients can't know, unless the function can't be reached any other way.
 */
export function cloudFrontViewerIp(opts: { originSecret?: { header: string; value: string } } = {}) {
  const expected = opts.originSecret && Buffer.from(opts.originSecret.value);
  return (c: Context): string | undefined => {
    if (opts.originSecret && expected) {
      const got = Buffer.from(c.req.header(opts.originSecret.header) ?? "");
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return undefined;
    }
    const h = c.req.header("cloudfront-viewer-address");
    return h?.slice(0, h.lastIndexOf(":")) || undefined;
  };
}

const STATUS = { invalid_phone: 400, invalid_code: 400, rate_limited: 429, unavailable: 503 } as const;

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
    const r = await d.startSignIn(str((await body(c)).phone), addr);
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

  routes.get("/team", async (c) => c.json({ team: await d.listTeam(c.get("principal")) }));
  routes.post("/team", async (c) => {
    const b = await body(c);
    const m = await d.addPerson(c.get("principal"), { phone: str(b.phone), name: str(b.name), roles: list(b.roles) });
    return c.json({ member: m }, 201);
  });
  routes.patch("/team/:id", async (c) => {
    const b = await body(c);
    const input = { name: b.name === undefined ? undefined : str(b.name), roles: b.roles === undefined ? undefined : list(b.roles) };
    return c.json({ member: await d.updateMember(c.get("principal"), c.req.param("id"), input) });
  });
  routes.delete("/team/:id", async (c) => {
    await d.removeMember(c.get("principal"), c.req.param("id"));
    return c.json({ ok: true });
  });
  routes.post("/team/:id/sign-out", async (c) => {
    await d.signOutEverywhere(c.get("principal"), c.req.param("id"));
    return c.json({ ok: true });
  });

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
  // Manager side.
  routes.post("/pair/:code/approve", async (c) => {
    const b = await body(c);
    const m = await d.approvePairing(c.get("principal"), c.req.param("code"), { name: str(b.name), roles: list(b.roles) });
    return c.json({ member: m }, 201);
  });

  return { routes, authenticate, requirePermission, requireSignedIn, sameOrigin };
}
