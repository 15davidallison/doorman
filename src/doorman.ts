import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { type CodeProvider, CodeProviderError } from "./codes.ts";
import { maskPhone, type PhoneParser, usPhone } from "./phone.ts";
import type { Item, Store } from "./store.ts";

/** A person (signs in by phone), a device (paired by a signed-in person), or a test runner (API key, testSignIn only). */
export type PrincipalKind = "person" | "device" | "test";

/** Role name → the permissions it grants. "*" grants every permission. */
export type RoleMap = Record<string, readonly string[]>;

/** Whoever is making a request. `phone` is E.164 and stays on the server: `publicPrincipal` leaves it out. */
export interface Principal {
  id: string;
  kind: PrincipalKind;
  name: string;
  phone?: string;
  roles: string[];
  permissions: string[];
}

/** A team member as an owner's screen shows them. */
export interface TeamMember {
  id: string;
  kind: PrincipalKind;
  name: string;
  /** Last four digits only. */
  phone?: string;
  roles: string[];
  /** False when the viewer can't change or remove this member (themselves, an admin, or someone with more rights). */
  editable: boolean;
}

export interface Session {
  /** The cookie value. Only its hash is stored. */
  id: string;
  /** How long the cookie should live, in seconds. */
  maxAgeS: number;
}

export interface SessionTimes {
  /** Signed out after this many days without use. Each use restarts the count. */
  idleDays: number;
  /** Signed out this many days after signing in, however often it's used. Omit for no limit. */
  maxDays?: number;
}

export interface DoormanOptions {
  store: Store;
  codes: CodeProvider;
  /**
   * Allows the fixed-code provider and test API keys. Off unless set to true: turn it on only for local development
   * and stages nobody else can reach.
   */
  testSignIn?: boolean;
  /** The app's roles. "admin" is built in (every permission) and can't be redefined or granted. */
  roles: RoleMap;
  /** Phone numbers that are always admins, from configuration (not the table). Remove one to revoke it. */
  admins?: string[];
  phone?: PhoneParser;
  sessions?: { person?: SessionTimes; device?: SessionTimes };
  /** Daily ceilings on texts sent: for the whole app (default 200) and for each number (default 20). */
  limits?: { textsPerDay?: number; codesPerNumberPerDay?: number };
  /**
   * How long every sign-in call takes, in milliseconds (plus jitter), whatever the number. Provider calls that
   * haven't answered by then are abandoned. Default 1500. Set 0 in tests.
   */
  minSignInMs?: number;
  /** Structured log events. Phone numbers in them are masked. Default: one JSON line on stdout. */
  log?: (event: string, data: Record<string, unknown>) => void;
  now?: () => number;
}

export type SignInError = "invalid_phone" | "invalid_code" | "rate_limited" | "unavailable";
export type StartResult = { ok: true } | { ok: false; error: SignInError };
export type CheckResult = { ok: true; session: Session; principal: Principal } | { ok: false; error: SignInError };
export type PairingStatus =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "approved"; session: Session; principal: Principal };

/** Thrown by team and pairing calls. `status` is the HTTP status an API should answer with. */
export class DoormanError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  readonly code: "invalid" | "forbidden" | "not_found" | "conflict";
  constructor(code: DoormanError["code"], message: string) {
    super(message);
    this.name = "DoormanError";
    this.code = code;
    this.status = ({ invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const)[code];
  }
}

/** The permission that lets someone see and manage the team and pair devices. */
export const TEAM_PERMISSION = "doorman.team";
/** The built-in role of configured admins. */
export const ADMIN_ROLE = "admin";

const TEST_KEY_PREFIX = "doorman_test_";
const PAIR_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
const PAIR_TTL_S = 600;
const RENEW_EVERY_MS = 3600_000; // write a session's last use at most hourly
const DAY_S = 86400;
const DEFAULT_SESSIONS: { person: SessionTimes; device: SessionTimes } = {
  person: { idleDays: 30, maxDays: 365 },
  device: { idleDays: 30 },
};

function checkTimes(t: SessionTimes, kind: string): SessionTimes {
  const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!positive(t.idleDays)) throw new Error(`doorman: sessions.${kind}.idleDays must be a positive number`);
  if (t.maxDays !== undefined && !positive(t.maxDays)) {
    throw new Error(`doorman: sessions.${kind}.maxDays must be a positive number, or left out for no limit`);
  }
  return t;
}

const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const token = () => randomBytes(32).toString("base64url");

const cleanName = (input: unknown): string | undefined => {
  if (typeof input !== "string") return undefined;
  const n = input.trim();
  return n.length >= 1 && n.length <= 60 && ![...n].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
    ? n
    : undefined;
};

/** What a browser may see about the signed-in principal: no phone number. */
export const publicPrincipal = (p: Principal) => ({
  id: p.id,
  kind: p.kind,
  name: p.name,
  roles: p.roles,
  permissions: p.permissions,
});

export type Doorman = ReturnType<typeof createDoorman>;

export function createDoorman(opts: DoormanOptions) {
  const { store, codes } = opts;
  const now = opts.now ?? Date.now;
  const sec = () => Math.floor(now() / 1000);
  const parsePhone = opts.phone ?? usPhone;
  const log =
    opts.log ?? ((event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ event, ...data })));
  const sessionTimes = {
    person: checkTimes({ ...DEFAULT_SESSIONS.person, ...opts.sessions?.person }, "person"),
    device: checkTimes({ ...DEFAULT_SESSIONS.device, ...opts.sessions?.device }, "device"),
  };
  const textsPerDay = opts.limits?.textsPerDay ?? 200;
  const codesPerNumberPerDay = opts.limits?.codesPerNumberPerDay ?? 20;
  const minSignInMs = opts.minSignInMs ?? 1500;
  const testSignIn = opts.testSignIn === true;
  /** Runs `fn`, then waits until `minSignInMs` (plus jitter) has passed. Provider calls get a deadline inside it. */
  async function padded<T>(fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    const until = performance.now() + (minSignInMs > 0 ? minSignInMs + randomInt(200) : 0);
    try {
      return await fn(minSignInMs > 300 ? AbortSignal.timeout(minSignInMs - 250) : undefined);
    } finally {
      const left = until - performance.now();
      if (left > 0) await new Promise((r) => setTimeout(r, left));
    }
  }

  if (codes.kind === "fixed" && !testSignIn) throw new Error("doorman: the fixed-code provider needs testSignIn: true");
  if (ADMIN_ROLE in opts.roles) throw new Error(`doorman: "${ADMIN_ROLE}" is built in and can't be redefined`);
  const roles: RoleMap = { ...opts.roles, [ADMIN_ROLE]: ["*"] };
  const admins = new Set(
    (opts.admins ?? []).map((a) => {
      const p = parsePhone(a);
      if (!p) throw new Error("doorman: an admins entry isn't a valid phone number");
      return p;
    }),
  );

  // ---------- helpers ----------

  const permissionsOf = (rs: string[]) => [...new Set(rs.flatMap((r) => roles[r] ?? []))].sort();
  const holds = (perms: string[], perm: string) => perms.includes("*") || perms.includes(perm);
  const can = (p: Principal | null | undefined, perm: string) => !!p && holds(p.permissions, perm);

  function toPrincipal(i: Item): Principal {
    const phone = typeof i.phone === "string" ? i.phone : undefined;
    const stored = (i.roles as string[] | undefined)?.filter((r) => r in roles && r !== ADMIN_ROLE) ?? [];
    const rs = phone && admins.has(phone) ? [ADMIN_ROLE, ...stored] : stored;
    return { id: i.sk, kind: i.kind as PrincipalKind, name: String(i.name ?? ""), phone, roles: rs, permissions: permissionsOf(rs) };
  }

  /**
   * A principal created by a configured admin's first sign-in exists only while their number stays in `admins`:
   * removing it from configuration ends their sessions and sign-in, like removing any other member.
   */
  const revokedAdmin = (i: Item) => i.viaAdmins === true && !(typeof i.phone === "string" && admins.has(i.phone));

  /**
   * Compares the admins list with the one last recorded in the table, once per process, and records a sign-out on
   * every removed admin's account: their sessions stay ended even if the number is added back later.
   */
  let adminsSynced: Promise<void> | undefined;
  const syncAdmins = () => {
    adminsSynced ??= (async () => {
      const current = [...admins].sort();
      const recorded = ((await store.get("SETTINGS", "admins"))?.phones as string[] | undefined) ?? [];
      for (const phone of recorded.filter((p) => !admins.has(p))) {
        const link = await store.get("PHONE", phone);
        const holder = link && (await store.get("PRINCIPAL", String(link.principalId)));
        if (holder?.viaAdmins === true) {
          await store.update("PRINCIPAL", holder.sk, { signedOutAt: now() });
        }
      }
      if (recorded.join(",") !== current.join(",")) await store.put({ pk: "SETTINGS", sk: "admins", phones: current });
    })().catch((e) => {
      adminsSynced = undefined; // try again on the next request
      throw e;
    });
    return adminsSynced;
  };

  async function loadPrincipal(id: string) {
    await syncAdmins();
    const i = await store.get("PRINCIPAL", id);
    if (!i) return undefined;
    if (revokedAdmin(i)) {
      // Record the revocation, so sessions from before it stay ended if the number is added back later.
      if (i.signedOutAt === undefined) await store.update("PRINCIPAL", id, { signedOutAt: now() });
      return undefined;
    }
    return { item: i, principal: toPrincipal(i) };
  }

  /** Fixed-window limit: true while `key` has been used fewer than `max` times in this window. */
  async function within(key: string, max: number, windowS: number) {
    const w = Math.floor(sec() / windowS);
    const n = await store.add("RATE", `${key}#${windowS}#${w}`, "n", 1, (w + 1) * windowS + 60);
    if (n > max) {
      log("ratelimit.hit", { key: key.replace(/\+\d+(\d{4})/, "…$1").replace(/:ip:.*$/, ":ip"), max, windowS });
      return false;
    }
    return true;
  }

  /** The member a number belongs to, if any. A link to a principal that's gone counts as no member. */
  async function lookupPhone(phone: string): Promise<Principal | undefined> {
    const link = await store.get("PHONE", phone);
    return link ? (await loadPrincipal(String(link.principalId)))?.principal : undefined;
  }

  const knownPhone = async (phone: string) => admins.has(phone) || (await lookupPhone(phone)) !== undefined;

  /**
   * Links `phone` to principal `id`, which must already be saved (so a failure between the two writes leaves an
   * unlinked principal, never a link to nothing). Replaces a link left pointing at a principal that's gone
   * (or a configured admin who has since been removed from `admins`).
   */
  async function linkPhone(phone: string, id: string): Promise<boolean> {
    if (await store.put({ pk: "PHONE", sk: phone, principalId: id }, { ifAbsent: true })) return true;
    const link = await store.get("PHONE", phone);
    if (!link) return false;
    const holder = await store.get("PRINCIPAL", String(link.principalId));
    if (holder && !revokedAdmin(holder)) return false;
    await store.delete("PHONE", phone, { equals: { field: "principalId", value: String(link.principalId) } });
    return store.put({ pk: "PHONE", sk: phone, principalId: id }, { ifAbsent: true });
  }

  async function principalForPhone(phone: string): Promise<Principal | undefined> {
    const found = await lookupPhone(phone);
    if (found || !admins.has(phone)) return found;
    // A configured admin signing in for the first time: give them a principal to hang sessions on.
    const id = randomUUID();
    await store.put({ pk: "PRINCIPAL", sk: id, kind: "person", name: "Admin", phone, roles: [], viaAdmins: true, createdAt: now() });
    if (!(await linkPhone(phone, id))) {
      await store.delete("PRINCIPAL", id); // a concurrent sign-in linked first: use theirs
      return lookupPhone(phone);
    }
    return (await loadPrincipal(id))?.principal;
  }

  async function createSession(p: Principal): Promise<Session> {
    const times = p.kind === "device" ? sessionTimes.device : sessionTimes.person;
    const id = token();
    const idleS = times.idleDays * DAY_S;
    const maxAt = times.maxDays !== undefined ? now() + times.maxDays * DAY_S * 1000 : undefined;
    await store.put({ pk: "SESSION", sk: sha(id), principalId: p.id, createdAt: now(), seenAt: now(), maxAt, expires: sec() + idleS });
    return { id, maxAgeS: idleS };
  }

  function grantable(actor: Principal, rs: unknown): string[] {
    if (!Array.isArray(rs) || rs.length === 0 || rs.some((r) => typeof r !== "string")) {
      throw new DoormanError("invalid", "roles must be a non-empty list");
    }
    for (const r of rs as string[]) {
      if (!(r in roles) || r === ADMIN_ROLE) throw new DoormanError("invalid", `unknown role: ${r}`);
      if (!roles[r].every((perm) => holds(actor.permissions, perm))) {
        throw new DoormanError("forbidden", `you can't grant ${r}`);
      }
    }
    return [...new Set(rs as string[])].sort();
  }

  /** Whether `actor` may change or remove `target`: not themselves, not an admin, nobody with rights they lack. */
  const outranks = (actor: Principal, target: Principal) =>
    actor.id !== target.id &&
    !target.roles.includes(ADMIN_ROLE) &&
    target.permissions.every((perm) => holds(actor.permissions, perm));

  function requireTeam(actor: Principal | null | undefined): asserts actor is Principal {
    if (!can(actor, TEAM_PERMISSION)) throw new DoormanError("forbidden", "not allowed");
  }

  async function editableTarget(actor: Principal, id: string) {
    const t = await loadPrincipal(id);
    if (!t) throw new DoormanError("not_found", "no such member");
    if (!outranks(actor, t.principal)) throw new DoormanError("forbidden", "you can't change this member");
    return t;
  }

  const member = (actor: Principal, p: Principal): TeamMember => ({
    id: p.id,
    kind: p.kind,
    name: p.name,
    ...(p.phone && { phone: maskPhone(p.phone) }),
    roles: p.roles,
    editable: outranks(actor, p),
  });

  // ---------- sign-in by phone code ----------

  /**
   * Texts a code if the number belongs to the team. Every number gets the same answers, team or not: a stranger
   * costs nothing and the reply doesn't say who's on the team.
   */
  const startSignIn = (input: string, ip: string) => padded((signal) => startSignInNow(input, ip, signal));
  async function startSignInNow(input: string, ip: string, signal?: AbortSignal): Promise<StartResult> {
    const phone = parsePhone(input);
    if (!phone) return { ok: false, error: "invalid_phone" };
    if (
      !(await within(`start:ip:${ip}`, 30, 3600)) ||
      !(await within(`start:${phone}:ip:${ip}`, 1, 30)) ||
      !(await within(`start:${phone}:ip:${ip}`, 5, 3600)) ||
      (!admins.has(phone) && !(await within(`start:${phone}`, codesPerNumberPerDay, DAY_S)))
    ) {
      return { ok: false, error: "rate_limited" };
    }
    const day = `texts#${DAY_S}#${Math.floor(sec() / DAY_S)}`;
    const capped = () => {
      log("signin.text_cap", { max: textsPerDay });
      return { ok: false, error: "unavailable" } as const;
    };
    if (!(await knownPhone(phone))) {
      if (codes.kind === "real" && Number((await store.get("RATE", day))?.n ?? 0) >= textsPerDay) return capped();
      log("signin.unknown", { phone: maskPhone(phone) });
      return { ok: true };
    }
    // Configured admins don't count toward the app's daily ceiling, so they can always sign in.
    const counted = codes.kind === "real" && !admins.has(phone);
    if (counted && (await store.add("RATE", day, "n", 1, sec() + 2 * DAY_S)) > textsPerDay) return capped();
    try {
      await codes.send(phone, signal);
      log("signin.code_sent", { phone: maskPhone(phone) });
    } catch (e) {
      const known = e instanceof CodeProviderError;
      log("signin.send_failed", { phone: maskPhone(phone), reason: known ? e.reason : "error", detail: String((e as Error).message) });
      if (counted && known && e.notSent) await store.add("RATE", day, "n", -1, sec() + 2 * DAY_S);
    }
    return { ok: true }; // the same as for a stranger, whatever the provider said
  }

  const checkSignIn = (input: string, code: string, ip: string) => padded((signal) => checkSignInNow(input, code, ip, signal));
  async function checkSignInNow(input: string, code: string, ip: string, signal?: AbortSignal): Promise<CheckResult> {
    const phone = parsePhone(input);
    if (!phone) return { ok: false, error: "invalid_code" };
    if (!(await within(`check:ip:${ip}`, 60, 3600)) || !(await within(`check:${phone}:ip:${ip}`, 10, 900))) {
      return { ok: false, error: "rate_limited" };
    }
    if (typeof code !== "string" || !/^\d{4,10}$/.test(code.trim())) return { ok: false, error: "invalid_code" };
    if (!(await knownPhone(phone))) return { ok: false, error: "invalid_code" };
    let ok = false;
    try {
      ok = await codes.check(phone, code.trim(), signal);
    } catch (e) {
      const known = e instanceof CodeProviderError;
      log("signin.check_failed", { phone: maskPhone(phone), reason: known ? e.reason : "error", detail: String((e as Error).message) });
    }
    if (!ok) {
      log("signin.failed", { phone: maskPhone(phone) });
      return { ok: false, error: "invalid_code" };
    }
    const principal = await principalForPhone(phone);
    if (!principal) return { ok: false, error: "invalid_code" };
    log("signin.ok", { principal: principal.id, phone: maskPhone(phone) });
    return { ok: true, session: await createSession(principal), principal };
  }

  // ---------- sessions ----------

  /**
   * The principal behind a session cookie, with their current roles, or null. Each use restarts the idle timer;
   * `renewed` is set when the cookie should be sent again with a fresh max age.
   */
  async function session(id: string | undefined): Promise<{ principal: Principal; renewed?: Session } | null> {
    if (!id || id.length > 100) return null;
    const s = await store.get("SESSION", sha(id));
    if (!s) return null;
    const maxAt = typeof s.maxAt === "number" ? s.maxAt : undefined;
    if (maxAt !== undefined && now() >= maxAt) return null;
    const p = await loadPrincipal(String(s.principalId));
    if (!p) return null; // removed: every session ends at once
    const signedOutAt = p.item.signedOutAt;
    if (typeof signedOutAt === "number" && Number(s.createdAt) <= signedOutAt) return null;
    if (now() - Number(s.seenAt) < RENEW_EVERY_MS) return { principal: p.principal };
    const times = p.principal.kind === "device" ? sessionTimes.device : sessionTimes.person;
    let idleS = times.idleDays * DAY_S;
    if (maxAt !== undefined) idleS = Math.min(idleS, Math.floor((maxAt - now()) / 1000));
    await store.update("SESSION", sha(id), { seenAt: now(), expires: sec() + idleS });
    return { principal: p.principal, renewed: { id, maxAgeS: idleS } };
  }

  async function signOut(id: string | undefined) {
    if (id && id.length <= 100) await store.delete("SESSION", sha(id));
  }

  // ---------- test principals (testSignIn only) ----------

  /**
   * Creates a test principal and returns its API key, the only time the key is shown. Needs `testSignIn`. Revoke it
   * by removing the principal from the team.
   */
  async function createTestPrincipal(input: { name: string; roles: string[] }) {
    if (!testSignIn) throw new DoormanError("forbidden", "test principals need testSignIn: true");
    const name = cleanName(input.name);
    if (!name) throw new DoormanError("invalid", "name must be 1-60 characters");
    for (const r of input.roles) {
      if (!(r in roles) || r === ADMIN_ROLE) throw new DoormanError("invalid", `unknown role: ${r}`);
    }
    const id = randomUUID();
    const key = TEST_KEY_PREFIX + token();
    await store.put({ pk: "KEY", sk: sha(key), principalId: id, createdAt: now() });
    await store.put({ pk: "PRINCIPAL", sk: id, kind: "test", name, roles: [...new Set(input.roles)].sort(), keyHash: sha(key), createdAt: now() });
    log("team.test_created", { principal: id });
    return { principal: (await loadPrincipal(id))?.principal as Principal, key };
  }

  /** The test principal behind an API key, or null. Always null without `testSignIn`. */
  async function apiKey(key: string | undefined): Promise<Principal | null> {
    if (!testSignIn || !key?.startsWith(TEST_KEY_PREFIX) || key.length > 100) return null;
    const k = await store.get("KEY", sha(key));
    if (!k) return null;
    return (await loadPrincipal(String(k.principalId)))?.principal ?? null;
  }

  // ---------- team ----------

  async function listTeam(actor: Principal | null | undefined): Promise<TeamMember[]> {
    requireTeam(actor);
    const items = await store.query("PRINCIPAL");
    return items
      .filter((i) => !revokedAdmin(i))
      .map((i) => member(actor, toPrincipal(i)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function addPerson(actor: Principal | null | undefined, input: { phone: string; name: string; roles: string[] }) {
    requireTeam(actor);
    const phone = parsePhone(input.phone);
    if (!phone) throw new DoormanError("invalid", "not a valid phone number");
    const name = cleanName(input.name);
    if (!name) throw new DoormanError("invalid", "name must be 1-60 characters");
    const rs = grantable(actor, input.roles);
    if (admins.has(phone)) throw new DoormanError("conflict", "that number is already on the team");
    const id = randomUUID();
    await store.put({ pk: "PRINCIPAL", sk: id, kind: "person", name, phone, roles: rs, createdAt: now(), createdBy: actor.id });
    if (!(await linkPhone(phone, id))) {
      await store.delete("PRINCIPAL", id);
      throw new DoormanError("conflict", "that number is already on the team");
    }
    log("team.added", { by: actor.id, principal: id, roles: rs });
    return member(actor, (await loadPrincipal(id))?.principal as Principal);
  }

  async function updateMember(actor: Principal | null | undefined, id: string, input: { name?: string; roles?: string[] }) {
    requireTeam(actor);
    await editableTarget(actor, id);
    const fields: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = cleanName(input.name);
      if (!name) throw new DoormanError("invalid", "name must be 1-60 characters");
      fields.name = name;
    }
    if (input.roles !== undefined) fields.roles = grantable(actor, input.roles);
    if (Object.keys(fields).length === 0) throw new DoormanError("invalid", "nothing to change: send name or roles");
    if (!(await store.update("PRINCIPAL", id, fields))) throw new DoormanError("not_found", "no such member");
    log("team.changed", { by: actor.id, principal: id, ...(fields.roles !== undefined && { roles: fields.roles }) });
    return member(actor, (await loadPrincipal(id))?.principal as Principal);
  }

  /** Removes a member. Their sessions and API key stop working at once. */
  async function removeMember(actor: Principal | null | undefined, id: string) {
    requireTeam(actor);
    const { item, principal } = await editableTarget(actor, id);
    // Link first: if a later write fails, what's left is a principal that can't sign in and can be removed again.
    if (principal.phone) await store.delete("PHONE", principal.phone, { equals: { field: "principalId", value: id } });
    if (typeof item.keyHash === "string") await store.delete("KEY", item.keyHash);
    await store.delete("PRINCIPAL", id);
    log("team.removed", { by: actor.id, principal: id });
  }

  /** Ends every session a member has (theirs to do for themselves, or a manager's for them). */
  async function signOutEverywhere(actor: Principal | null | undefined, id: string) {
    if (!actor) throw new DoormanError("forbidden", "not allowed");
    if (actor.id !== id) {
      requireTeam(actor);
      await editableTarget(actor, id);
    }
    if (!(await store.update("PRINCIPAL", id, { signedOutAt: now() }))) throw new DoormanError("not_found", "no such member");
    log("team.signed_out", { by: actor.id, principal: id });
  }

  // ---------- device pairing ----------
  // The device asks for a code and shows it; a signed-in team manager enters it and picks the device's name and
  // roles; the device, polling with its private token, then gets its own long-lived session.

  async function startPairing(ip: string) {
    if (!(await within(`pair:ip:${ip}`, 10, 3600))) throw new DoormanError("forbidden", "too many pairing codes");
    const secret = token();
    for (;;) {
      const code = Array.from({ length: 8 }, () => PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)]).join("");
      const item = { pk: "PAIR", sk: code, tokenHash: sha(secret), expires: sec() + PAIR_TTL_S };
      if (await store.put(item, { ifAbsent: true })) {
        return { code: `${code.slice(0, 4)}-${code.slice(4)}`, token: secret, expiresInS: PAIR_TTL_S };
      }
    }
  }

  const pairKey = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();

  async function approvePairing(actor: Principal | null | undefined, code: string, input: { name: string; roles: string[] }) {
    requireTeam(actor);
    const name = cleanName(input.name);
    if (!name) throw new DoormanError("invalid", "name must be 1-60 characters");
    const rs = grantable(actor, input.roles);
    const key = pairKey(String(code));
    const pending = await store.get("PAIR", key);
    if (!pending || pending.principalId) throw new DoormanError("not_found", "that code has expired");
    const id = randomUUID();
    await store.put({ pk: "PRINCIPAL", sk: id, kind: "device", name, roles: rs, createdAt: now(), createdBy: actor.id });
    // Only the first approval wins; a second manager approving at the same moment gets "expired" and leaves nothing.
    if (!(await store.update("PAIR", key, { principalId: id }, { lacks: "principalId" }))) {
      await store.delete("PRINCIPAL", id);
      throw new DoormanError("not_found", "that code has expired");
    }
    log("team.device_paired", { by: actor.id, principal: id, roles: rs });
    return member(actor, (await loadPrincipal(id))?.principal as Principal);
  }

  async function pairingStatus(code: string, secret: string): Promise<PairingStatus> {
    const key = pairKey(String(code));
    const pending = await store.get("PAIR", key);
    if (!pending || typeof secret !== "string" || pending.tokenHash !== sha(secret)) return { status: "expired" };
    if (!pending.principalId) return { status: "pending" };
    // Claim the approval with one conditional delete: of two polls arriving together, only one gets a session.
    const claimed = await store.delete("PAIR", key, { equals: { field: "principalId", value: String(pending.principalId) } });
    if (!claimed) return { status: "expired" };
    const p = await loadPrincipal(String(pending.principalId));
    if (!p) return { status: "expired" };
    return { status: "approved", session: await createSession(p.principal), principal: p.principal };
  }

  return {
    can,
    startSignIn,
    checkSignIn,
    session,
    signOut,
    apiKey,
    createTestPrincipal,
    listTeam,
    addPerson,
    updateMember,
    removeMember,
    signOutEverywhere,
    startPairing,
    approvePairing,
    pairingStatus,
    /** The roles an app declared, plus "admin". */
    roles: Object.freeze({ ...roles }),
    testSignIn,
  };
}
