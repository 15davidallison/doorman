import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { type CodeProvider, CodeProviderError } from "./codes.ts";
import { maskPhone, type PhoneParser, usPhone } from "./phone.ts";
import type { Item, Store } from "./store.ts";

/** A person (signs in by phone), a device (paired by a signed-in person), or a test runner (API key, testSignIn only). */
export type PrincipalKind = "person" | "device" | "test";

/** Role name → the permissions it grants. "*" grants every permission. */
export type RoleMap = Record<string, readonly string[]>;

/** Permission → what it lets someone do, in words a role screen can show. Setting one turns on managed roles. */
export type PermissionCatalog = Record<string, string>;

/** Whoever is making a request. `phone` is E.164 and stays on the server: `publicPrincipal` leaves it out. */
export interface Principal {
  id: string;
  kind: PrincipalKind;
  name: string;
  phone?: string;
  /** Linked external identities, `<provider>:<subject>` (e.g. `github:12345`). Absent when there are none. */
  identities?: string[];
  roles: string[];
  permissions: string[];
  /** Devices only: the ID of whoever paired it, who may have left since. */
  pairedBy?: string;
}

/** A team member as an owner's screen shows them. */
export interface TeamMember {
  id: string;
  kind: PrincipalKind;
  name: string;
  /** Last four digits only. */
  phone?: string;
  /** Linked external identities, `<provider>:<subject>`. */
  identities: string[];
  roles: string[];
  /** Devices only: the ID of the member who paired it. If nobody on the team has that ID, they have left. */
  pairedBy?: string;
  /** False when the viewer can't change or remove this member (themselves, an admin, or someone with more rights). */
  editable: boolean;
}

/** A role as a managed-roles screen shows it. */
export interface ManagedRole {
  name: string;
  permissions: string[];
  /** How many principals hold it. A role that anyone holds can't be deleted. */
  members: number;
  /** `code`: declared in the app's `roles`, changed only by a deploy. `table`: created at run time. */
  source: "code" | "table";
  /** False for code roles, and when the viewer lacks `doorman.roles.edit`. */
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

/**
 * What the screen where a code is requested shows about texts, so each consent can be recorded against it. Required
 * with a real code provider.
 */
export interface ConsentNotice {
  /**
   * Names this notice and the terms it links to, e.g. "2026-12-20" (1-40 of A-Z, a-z, 0-9, ".", "_", "-"). Change it
   * whenever the notice or the terms page changes. The sign-in screen sends the version it showed.
   */
  version: string;
  /** The notice's exact wording, e.g. "Message and data rates may apply. Terms and Privacy Policy". */
  notice: string;
  /** The Terms and Privacy Policy the notice links to: an https URL or a path on the app. */
  termsUrl: string;
}

/** About a code request, from the request itself. Kept with the consent record. */
export interface SignInContext {
  /** The consent notice version the screen showed. Required when `consent` is set. */
  consentVersion?: string;
  /** The browser's User-Agent. */
  userAgent?: string;
  /** The page the code was requested from. Only its origin and path are kept. */
  page?: string;
}

export interface DoormanOptions {
  store: Store;
  /** The code provider. With `testCodes`, the one used only while real sign-in is on. */
  codes: CodeProvider;
  /**
   * For test stages that sometimes need real codes: the fixed-code provider, used instead of `codes` except until the
   * time in the table's `SETTINGS`/`signin` item (`realSignInUntil`, see the README's "Timed real sign-in"). Needs
   * `testSignIn: true` and a real provider in `codes`.
   */
  testCodes?: CodeProvider;
  /**
   * The consent notice next to the phone field. Required with a real code provider: before each text, doorman
   * records that the number's owner asked for it under this notice (see the README's "Consent records"), and code
   * requests that don't name this version are refused.
   */
  consent?: ConsentNotice;
  /**
   * Allows the fixed-code provider and test API keys. Off unless set to true: turn it on only for local development
   * and stages the public can't reach (with `testCodes`, whenever real sign-in is off).
   */
  testSignIn?: boolean;
  /**
   * The app's roles. "admin" is built in (every permission) and can't be redefined or granted. With `permissions`,
   * these stay authoritative: they can't be changed or deleted at run time, and a deploy changes them.
   */
  roles: RoleMap;
  /**
   * The permission catalog. Setting it turns on **managed roles**: roles live in the table and people with
   * `doorman.roles.edit` create, change and delete them. Roles may then hold only catalog permissions (or "*").
   * doorman's own (`doorman.team`, `doorman.pair`, `doorman.roles.view`, `doorman.roles.edit`) are added if missing.
   * Leave it out to keep fixed roles in code.
   */
  permissions?: PermissionCatalog;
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

/** `consent_required`: the request didn't name the current consent notice version (an old or broken screen). */
export type SignInError = "invalid_phone" | "invalid_code" | "rate_limited" | "unavailable" | "consent_required";
export type StartResult = { ok: true } | { ok: false; error: SignInError };
export type CheckResult = { ok: true; session: Session; principal: Principal } | { ok: false; error: SignInError };
/** `unknown_identity`: no principal is linked to it. Tell the person no more than you would for a wrong code. */
export type SignInWithResult =
  | { ok: true; session: Session; principal: Principal }
  | { ok: false; error: "unknown_identity" };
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

/** The permission that lets someone see and manage the team, devices included. It includes `doorman.pair`. */
export const TEAM_PERMISSION = "doorman.team";
/** The permission that lets someone pair devices, with roles they could grant, without managing the team. */
export const PAIR_PERMISSION = "doorman.pair";
/** The permission that lets someone see the roles and the permission catalog (managed roles only). */
export const ROLES_VIEW_PERMISSION = "doorman.roles.view";
/**
 * The permission that lets someone create, change and delete run-time roles, whatever they hold themselves (managed
 * roles only). It's a delegation of trust: a holder can put any permission in a role they hold, so give it only to
 * people you'd trust as an admin.
 */
export const ROLES_EDIT_PERMISSION = "doorman.roles.edit";
/** The built-in role of configured admins. */
export const ADMIN_ROLE = "admin";

const BUILT_IN_PERMISSIONS: PermissionCatalog = {
  [TEAM_PERMISSION]: "See the team, add, change and remove people, and pair devices",
  [PAIR_PERMISSION]: "Pair devices",
  [ROLES_VIEW_PERMISSION]: "See the roles and what each permission allows",
  [ROLES_EDIT_PERMISSION]: "Create, change and delete roles, with any permission (trusted like an admin)",
};
const PERMISSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
// <provider>:<subject>. The subject is printable ASCII without spaces, e.g. a GitHub numeric user ID.
const IDENTITY_RE = /^[a-z][a-z0-9-]{0,19}:[\x21-\x7e]{1,100}$/;
const MAX_IDENTITIES = 10;
const own = (o: object, k: string) => Object.hasOwn(o, k);

const TEST_KEY_PREFIX = "doorman_test_";
const PAIR_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
/** How long a name stays reserved if the process dies while saving it. Far longer than the writes take. */
const NAME_LOCK_S = 60;
const PAIR_TTL_S = 600;
const RENEW_EVERY_MS = 3600_000; // write a session's last use at most hourly
const DAY_S = 86400;
/** How long a read of the `realSignInUntil` setting is used before it's read again. */
const SIGNIN_SETTING_MS = 10_000;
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

function checkCatalog(input: unknown): PermissionCatalog {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("doorman: permissions must be an object of permission → description");
  }
  const out: PermissionCatalog = { ...BUILT_IN_PERMISSIONS };
  for (const [p, description] of Object.entries(input)) {
    if (!PERMISSION_RE.test(p)) throw new Error(`doorman: permission "${p}" must be 1-64 of A-Z, a-z, 0-9, ".", "_", ":", "-"`);
    if (typeof description !== "string" || description.length === 0 || description.length > 200) {
      throw new Error(`doorman: permission "${p}" needs a description of 1-200 characters`);
    }
    out[p] = description;
  }
  return out;
}

const CONSENT_VERSION_RE = /^[A-Za-z0-9._-]{1,40}$/;

function checkConsent(c: ConsentNotice): ConsentNotice {
  if (!c || typeof c !== "object") throw new Error("doorman: consent must be { version, notice, termsUrl }");
  if (typeof c.version !== "string" || !CONSENT_VERSION_RE.test(c.version)) {
    throw new Error('doorman: consent.version must be 1-40 of A-Z, a-z, 0-9, ".", "_", "-"');
  }
  if (typeof c.notice !== "string" || c.notice.trim().length === 0 || c.notice.length > 1000) {
    throw new Error("doorman: consent.notice must be the notice's wording, 1-1000 characters");
  }
  if (typeof c.termsUrl !== "string" || !/^(https:\/\/[^\s]+|\/[^\s]*)$/.test(c.termsUrl) || c.termsUrl.length > 500) {
    throw new Error("doorman: consent.termsUrl must be an https URL or a path starting with /");
  }
  return { version: c.version, notice: c.notice, termsUrl: c.termsUrl };
}

/** Printable text, at most `max` characters, or undefined. For what a client reports about itself. */
const reported = (v: unknown, max: number) => {
  if (typeof v !== "string") return undefined;
  const t = [...v]
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join("")
    .trim()
    .slice(0, max);
  return t.length > 0 ? t : undefined;
};

/** A page's origin and path, without query or fragment (they can carry tokens). */
const pageOf = (v: unknown) => {
  if (typeof v !== "string" || v.length > 2000) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? reported(`${u.origin}${u.pathname}`, 300) : undefined;
  } catch {
    return undefined;
  }
};

const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const token = () => randomBytes(32).toString("base64url");

/**
 * A name, trimmed and with runs of spaces collapsed. Printable ASCII only, so a name can't imitate another with
 * invisible characters or look-alike letters from another alphabet.
 */
function checkName(input: unknown): string {
  const name = typeof input === "string" ? input.trim().replace(/ +/g, " ") : "";
  if (!/^[\x20-\x7e]{1,60}$/.test(name)) {
    throw new DoormanError("invalid", "name must be 1-60 characters: unaccented letters, digits, spaces and punctuation");
  }
  return name;
}

/** What makes two names the same: "Sam  Lee" and "sam lee" are one name. */
const nameKey = (name: unknown) => String(name ?? "").trim().replace(/ +/g, " ").toLowerCase();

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
  const { store, testCodes } = opts;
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

  if (opts.codes.kind === "fixed" && !testSignIn) throw new Error("doorman: the fixed-code provider needs testSignIn: true");
  if (testCodes) {
    if (!testSignIn) throw new Error("doorman: testCodes needs testSignIn: true");
    if (testCodes.kind !== "fixed" || opts.codes.kind !== "real") {
      throw new Error("doorman: testCodes must be a fixed-code provider, with a real one in codes");
    }
  }
  const consent = opts.consent === undefined ? undefined : checkConsent(opts.consent);
  if (opts.codes.kind === "real" && !consent) {
    throw new Error("doorman: a real code provider needs consent: { version, notice, termsUrl }, what the sign-in screen shows");
  }
  // The notice's key holds a hash of its wording, so a wording change under an unchanged version can't make earlier
  // records point at text they weren't given.
  const noticeKey = consent && `${consent.version}#${sha(`${consent.notice}\n${consent.termsUrl}`).slice(0, 16)}`;
  if (own(opts.roles, ADMIN_ROLE)) throw new Error(`doorman: "${ADMIN_ROLE}" is built in and can't be redefined`);
  const managed = opts.permissions !== undefined;
  const catalog: PermissionCatalog = managed ? checkCatalog(opts.permissions) : {};
  if (managed) {
    for (const [r, perms] of Object.entries(opts.roles)) {
      if (!ROLE_NAME_RE.test(r)) throw new Error(`doorman: role name "${r}" must be 1-40 of a-z, 0-9, ".", "_", "-"`);
      const unknown = perms.find((p) => p !== "*" && !own(catalog, p));
      if (unknown) throw new Error(`doorman: role "${r}" holds "${unknown}", which isn't in the permissions catalog`);
    }
  }
  const roles: RoleMap = { ...opts.roles, [ADMIN_ROLE]: ["*"] };
  const admins = new Set(
    (opts.admins ?? []).map((a) => {
      const p = parsePhone(a);
      if (!p) throw new Error("doorman: an admins entry isn't a valid phone number");
      return p;
    }),
  );

  // ---------- which codes ----------

  let signInSetting: { readAt: number; realUntil: number } | undefined;
  /**
   * The provider in force now. With `testCodes`, the real one until the table's `realSignInUntil`: an end time, so it
   * reverts by itself. The setting is read at most every SIGNIN_SETTING_MS; a failed read fails the sign-in call
   * rather than falling back to the fixed code.
   */
  async function currentCodes(): Promise<CodeProvider> {
    if (!testCodes) return opts.codes;
    if (!signInSetting || now() - signInSetting.readAt >= SIGNIN_SETTING_MS) {
      const until = (await store.get("SETTINGS", "signin"))?.realSignInUntil;
      signInSetting = { readAt: now(), realUntil: typeof until === "number" ? until : 0 };
    }
    return now() < signInSetting.realUntil ? opts.codes : testCodes;
  }

  // ---------- helpers ----------

  /** What `rs` add up to. `doorman.team` brings `doorman.pair`, so whoever manages the team can also grant pairing. */
  const permissionsOf = (rs: string[], rm: RoleMap) => {
    const perms = new Set(rs.flatMap((r) => (own(rm, r) ? rm[r] : [])));
    if (perms.has(TEAM_PERMISSION)) perms.add(PAIR_PERMISSION);
    return [...perms].sort();
  };
  const holds = (perms: readonly string[], perm: string) => perms.includes("*") || perms.includes(perm);
  const holdsAll = (perms: readonly string[], wanted: readonly string[]) => wanted.every((w) => holds(perms, w));
  const can = (p: Principal | null | undefined, perm: string) => !!p && holds(p.permissions, perm);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

  function toPrincipal(i: Item, rm: RoleMap): Principal {
    const phone = typeof i.phone === "string" ? i.phone : undefined;
    const identities = strings(i.identities);
    const stored = strings(i.roles).filter((r) => own(rm, r) && r !== ADMIN_ROLE);
    const rs = phone && admins.has(phone) ? [ADMIN_ROLE, ...stored] : stored;
    return {
      id: i.sk,
      kind: i.kind as PrincipalKind,
      name: String(i.name ?? ""),
      phone,
      ...(identities.length > 0 && { identities }),
      roles: rs,
      permissions: permissionsOf(rs, rm),
      ...(i.kind === "device" && typeof i.createdBy === "string" && { pairedBy: i.createdBy }),
    };
  }

  // ---------- managed roles: the table holds them ----------

  /** A stored role's permissions, minus any the catalog no longer lists (removing one from code revokes it). */
  const effective = (v: unknown) => [...new Set(strings(v).filter((p) => p === "*" || own(catalog, p)))].sort();

  const inCode = (name: string) => own(roles, name); // the app's roles and "admin"

  /**
   * The roles in force: the code's, plus (managed) those created at run time, read fresh on every call. A table role
   * with a code role's name is ignored: code wins.
   */
  async function currentRoles(): Promise<RoleMap> {
    if (!managed) return roles;
    const rm: Record<string, readonly string[]> = {};
    for (const i of await store.query("ROLE")) if (!inCode(i.sk)) rm[i.sk] = effective(i.permissions);
    return { ...rm, ...roles };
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
          log("team.admin_removed", { principal: holder.sk, name: holder.name });
        }
      }
      if (recorded.join(",") !== current.join(",")) await store.put({ pk: "SETTINGS", sk: "admins", phones: current });
    })().catch((e) => {
      adminsSynced = undefined; // try again on the next request
      throw e;
    });
    return adminsSynced;
  };

  async function loadPrincipal(id: string, rm?: RoleMap) {
    await syncAdmins();
    const i = await store.get("PRINCIPAL", id);
    if (!i) return undefined;
    if (revokedAdmin(i)) {
      // Record the revocation, so sessions from before it stay ended if the number is added back later.
      // Always a fresh stamp: after a remove, re-add, remove cycle the old one predates the sessions in between.
      await store.update("PRINCIPAL", id, { signedOutAt: now() });
      return undefined;
    }
    return { item: i, principal: toPrincipal(i, rm ?? (await currentRoles())) };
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

  /**
   * The member a phone number (`PHONE`) or identity (`IDENTITY`) belongs to, if any. A link to a principal that's
   * gone counts as no member.
   */
  async function lookup(pk: "PHONE" | "IDENTITY", key: string): Promise<Principal | undefined> {
    const link = await store.get(pk, key);
    return link ? (await loadPrincipal(String(link.principalId)))?.principal : undefined;
  }
  const lookupPhone = (phone: string) => lookup("PHONE", phone);

  const knownPhone = async (phone: string) => admins.has(phone) || (await lookupPhone(phone)) !== undefined;

  /**
   * Links a phone number or identity to principal `id`, which must already be saved (so a failure between the two
   * writes leaves an unlinked principal, never a link to nothing). Replaces a link left pointing at a principal
   * that's gone (or a configured admin who has since been removed from `admins`).
   */
  async function link(pk: "PHONE" | "IDENTITY", key: string, id: string): Promise<boolean> {
    if (await store.put({ pk, sk: key, principalId: id }, { ifAbsent: true })) return true;
    const existing = await store.get(pk, key);
    if (!existing) return false;
    const holder = await store.get("PRINCIPAL", String(existing.principalId));
    if (holder && !revokedAdmin(holder)) return false;
    await store.delete(pk, key, { equals: { field: "principalId", value: String(existing.principalId) } });
    return store.put({ pk, sk: key, principalId: id }, { ifAbsent: true });
  }
  const linkPhone = (phone: string, id: string) => link("PHONE", phone, id);
  const unlink = (pk: "PHONE" | "IDENTITY", key: string, id: string) =>
    store.delete(pk, key, { equals: { field: "principalId", value: id } });

  /**
   * Runs `save`, which writes `name` to principal `id`, only if no other principal has that name. The `NAME` item
   * reserves it meanwhile, so of two saves at once only one goes ahead; after that the saved principal itself holds
   * the name. A removed admin's name stays taken, as they return with it if their number does, except for a
   * principal with the same `phone`. A holder that `replace` accepts doesn't count: `save` gets it, to delete.
   */
  async function withName<T>(
    name: string,
    { id, phone, replace }: { id: string; phone?: string; replace?: (holder: Item) => boolean },
    save: (replaced: Item[]) => Promise<T>,
  ): Promise<T> {
    const taken = () => new DoormanError("conflict", "that name is already on the team");
    const key = nameKey(name);
    const lock = token();
    if (!(await store.put({ pk: "NAME", sk: key, lock, expires: sec() + NAME_LOCK_S }, { ifAbsent: true }))) throw taken();
    try {
      const sameHolder = (i: Item) => i.sk === id || (phone !== undefined && i.phone === phone && revokedAdmin(i));
      const holders = (await store.query("PRINCIPAL")).filter((i) => nameKey(i.name) === key && !sameHolder(i));
      if (holders.some((i) => !replace?.(i))) throw taken();
      return await save(holders);
    } finally {
      // If this fails the reservation expires by itself, so it mustn't fail a save that worked.
      await store.delete("NAME", key, { equals: { field: "lock", value: lock } }).catch(() => undefined);
    }
  }

  /** Saves a configured admin's principal as "Admin", or "Admin 2" and so on when that's taken. */
  async function saveNewAdmin(id: string, phone: string) {
    for (let n = 1; ; n++) {
      const name = n === 1 ? "Admin" : `Admin ${n}`;
      try {
        await withName(name, { id, phone }, () =>
          store.put({ pk: "PRINCIPAL", sk: id, kind: "person", name, phone, roles: [], viaAdmins: true, createdAt: now() }),
        );
        return;
      } catch (e) {
        if (!(e instanceof DoormanError && e.code === "conflict")) throw e;
      }
    }
  }

  async function principalForPhone(phone: string): Promise<Principal | undefined> {
    const found = await lookupPhone(phone);
    if (found || !admins.has(phone)) return found;
    // A configured admin signing in for the first time: give them a principal to hang sessions on.
    const id = randomUUID();
    await saveNewAdmin(id, phone);
    if (!(await linkPhone(phone, id))) {
      await store.delete("PRINCIPAL", id); // a concurrent sign-in linked first: use theirs
      return lookupPhone(phone);
    }
    const created = (await loadPrincipal(id))?.principal;
    if (created) log("team.admin_added", { principal: id, name: created.name });
    return created;
  }

  async function createSession(p: Principal): Promise<Session> {
    const times = p.kind === "device" ? sessionTimes.device : sessionTimes.person;
    const id = token();
    const idleS = times.idleDays * DAY_S;
    const maxAt = times.maxDays !== undefined ? now() + times.maxDays * DAY_S * 1000 : undefined;
    await store.put({ pk: "SESSION", sk: sha(id), principalId: p.id, createdAt: now(), seenAt: now(), maxAt, expires: sec() + idleS });
    return { id, maxAgeS: idleS };
  }

  /**
   * The roles `actor` may grant: those whose permissions they all hold, checked against each role as it is now. A
   * holder later gets whatever the role holds then; only role editors (`doorman.roles.edit`), trusted like admins,
   * can widen it.
   */
  function grantable(actor: Principal, rs: unknown, rm: RoleMap): string[] {
    if (!Array.isArray(rs) || rs.length === 0 || rs.some((r) => typeof r !== "string")) {
      throw new DoormanError("invalid", "roles must be a non-empty list");
    }
    for (const r of rs as string[]) {
      if (!own(rm, r) || r === ADMIN_ROLE) throw new DoormanError("invalid", `unknown role: ${r}`);
      if (!holdsAll(actor.permissions, rm[r])) {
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

  async function editableTarget(actor: Principal, id: string, rm?: RoleMap) {
    const t = await loadPrincipal(id, rm);
    if (!t) throw new DoormanError("not_found", "no such member");
    if (!outranks(actor, t.principal)) throw new DoormanError("forbidden", "you can't change this member");
    return t;
  }

  const member = (actor: Principal, p: Principal): TeamMember => ({
    id: p.id,
    kind: p.kind,
    name: p.name,
    ...(p.phone && { phone: maskPhone(p.phone) }),
    identities: p.identities ?? [],
    roles: p.roles,
    ...(p.pairedBy && { pairedBy: p.pairedBy }),
    editable: outranks(actor, p),
  });

  const parseIdentity = (v: unknown) => (typeof v === "string" && IDENTITY_RE.test(v) ? v : undefined);
  const identityOf = (provider: unknown, subject: unknown) =>
    typeof provider === "string" && typeof subject === "string" ? parseIdentity(`${provider}:${subject}`) : undefined;
  const providerOf = (identity: string) => identity.slice(0, identity.indexOf(":"));

  // ---------- consent records ----------
  // Evidence that each text was asked for, under which notice: kept forever (no `expires`), as messaging rules ask
  // senders to keep proof of consent and of opt-outs. Only numbers that are really texted get one.

  let noticeSaved: Promise<unknown> | undefined;
  /** Writes the notice's wording once per process (and once per table: the key includes a hash of it). */
  const saveNotice = (c: ConsentNotice, key: string) => {
    noticeSaved ??= store
      .put({ pk: "CONSENT_NOTICE", sk: key, version: c.version, notice: c.notice, termsUrl: c.termsUrl, createdAt: now() }, { ifAbsent: true })
      .catch((e) => {
        noticeSaved = undefined;
        throw e;
      });
    return noticeSaved;
  };

  /** Records a consent event for `phone` and returns its sort key. */
  async function recordConsent(phone: string, fields: Record<string, unknown>) {
    const sk = `${new Date(now()).toISOString()}#${randomBytes(6).toString("base64url")}`;
    await store.put({ pk: `CONSENT#${phone}`, sk, at: now(), channel: "sms", ...fields });
    return sk;
  }

  // ---------- sign-in by phone code ----------

  /**
   * Texts a code if the number belongs to the team. Every number gets the same answers, team or not: a stranger
   * costs nothing and the reply doesn't say who's on the team.
   */
  const startSignIn = (input: string, ip: string, ctx: SignInContext = {}) =>
    padded((signal) => startSignInNow(input, ip, ctx, signal));
  async function startSignInNow(input: string, ip: string, ctx: SignInContext, signal?: AbortSignal): Promise<StartResult> {
    const phone = parsePhone(input);
    if (!phone) return { ok: false, error: "invalid_phone" };
    // Before anything about the number, so the answer says nothing about it.
    if (consent && ctx?.consentVersion !== consent.version) return { ok: false, error: "consent_required" };
    if (
      !(await within(`start:ip:${ip}`, 30, 3600)) ||
      !(await within(`start:${phone}:ip:${ip}`, 1, 30)) ||
      !(await within(`start:${phone}:ip:${ip}`, 5, 3600)) ||
      !(await within(`start:${phone}`, codesPerNumberPerDay, DAY_S))
    ) {
      return { ok: false, error: "rate_limited" };
    }
    const codes = await currentCodes();
    const day = `texts#${DAY_S}#${Math.floor(sec() / DAY_S)}`;
    const capped = () => {
      log("signin.text_cap", { max: textsPerDay });
      return { ok: false, error: "unavailable" } as const;
    };
    const holder = await lookupPhone(phone);
    if (!holder && !admins.has(phone)) {
      if (codes.kind === "real" && Number((await store.get("RATE", day))?.n ?? 0) >= textsPerDay) return capped();
      log("signin.unknown", { phone: maskPhone(phone) });
      return { ok: true };
    }
    const counted = codes.kind === "real";
    if (counted && (await store.add("RATE", day, "n", 1, sec() + 2 * DAY_S)) > textsPerDay) return capped();
    // A real text: record the consent first. If that write fails, nothing is sent.
    let consentKey: string | undefined;
    const who = holder ? { principalId: holder.id } : {};
    if (counted && consent && noticeKey) {
      const userAgent = reported(ctx.userAgent, 300);
      const page = pageOf(ctx.page);
      try {
        await saveNotice(consent, noticeKey);
        consentKey = await recordConsent(phone, {
          type: "opt_in",
          method: "sign_in_form",
          notice: noticeKey,
          version: consent.version,
          ip,
          ...(userAgent && { userAgent }),
          ...(page && { page }),
          ...who,
        });
      } catch (e) {
        await store.add("RATE", day, "n", -1, sec() + 2 * DAY_S); // no text after all
        throw e;
      }
      log("signin.consent_recorded", { phone: maskPhone(phone), version: consent.version });
    }
    try {
      const sent = await codes.send(phone, signal);
      log("signin.code_sent", { phone: maskPhone(phone) });
      const ref = sent && typeof sent.ref === "string" ? sent.ref.slice(0, 100) : undefined;
      if (consentKey && ref) {
        // Links the record to the provider's own log of the send. The text has gone, so a failure here only logs.
        await store.update(`CONSENT#${phone}`, consentKey, { providerRef: ref }).catch((e) => {
          log("signin.consent_ref_failed", { phone: maskPhone(phone), detail: String((e as Error).message) });
        });
      }
    } catch (e) {
      const known = e instanceof CodeProviderError;
      log("signin.send_failed", { phone: maskPhone(phone), reason: known ? e.reason : "error", detail: String((e as Error).message) });
      if (counted && known && e.notSent) await store.add("RATE", day, "n", -1, sec() + 2 * DAY_S);
      if (counted && known && e.reason === "opted_out") {
        // The provider refused because the recipient unsubscribed: keep that too. The answer stays the same either way.
        await recordConsent(phone, { type: "opt_out", method: "provider_refused", detail: String(e.message).slice(0, 200), ...who }).then(
          () => log("signin.opted_out", { phone: maskPhone(phone) }),
          (err) => log("signin.opt_out_failed", { phone: maskPhone(phone), detail: String((err as Error).message) }),
        );
      }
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
    const codes = await currentCodes();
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

  // ---------- sign-in by a linked identity ----------

  /**
   * Starts a session for the principal linked to `<provider>:<subject>`, an identity **your app has already
   * verified** (e.g. the numeric user ID from a GitHub OAuth callback; never a renameable login). doorman checks
   * nothing about the identity itself. Unknown identities create nothing.
   */
  async function signInWith(provider: string, subject: string): Promise<SignInWithResult> {
    const identity = identityOf(provider, subject);
    const principal = identity ? await lookup("IDENTITY", identity) : undefined;
    if (!identity || !principal) {
      log("signin.unknown_identity", { provider: String(provider).slice(0, 20) });
      return { ok: false, error: "unknown_identity" };
    }
    const session = await createSession(principal);
    // An unlink between the lookup and the session write would miss this session (it signs out sessions created
    // before it), so make sure the identity still belongs to them now that the session exists.
    if ((await store.get("IDENTITY", identity))?.principalId !== principal.id) {
      await signOut(session.id);
      log("signin.unknown_identity", { provider: providerOf(identity) });
      return { ok: false, error: "unknown_identity" };
    }
    log("signin.ok", { principal: principal.id, via: providerOf(identity) });
    return { ok: true, session, principal };
  }

  /**
   * Links an identity to the signed-in person themselves. Call it only after your app has verified the identity
   * in this request (e.g. a GitHub OAuth callback while they're signed in); it's how an admin, whom the team API
   * can't change, adds a second way in. Refused if the identity belongs to someone else.
   */
  async function linkIdentity(principal: Principal | null | undefined, provider: string, subject: string) {
    if (!principal) throw new DoormanError("forbidden", "not allowed");
    const identity = identityOf(provider, subject);
    if (!identity) throw new DoormanError("invalid", "not a valid identity");
    const t = await loadPrincipal(principal.id);
    if (!t) throw new DoormanError("not_found", "no such member");
    if (t.principal.kind !== "person") throw new DoormanError("invalid", "only people can have linked identities");
    const id = t.principal.id;
    // The link first, then the list: the list never names an identity that doesn't sign this person in, so the
    // "only way in" check in removeIdentity can trust it.
    const mine = (await store.get("IDENTITY", identity))?.principalId === id;
    if (!mine) {
      if (strings(t.item.identities).length >= MAX_IDENTITIES) throw new DoormanError("invalid", `at most ${MAX_IDENTITIES} identities`);
      if (!(await link("IDENTITY", identity, id))) throw new DoormanError("conflict", "that identity is already on the team");
    }
    const added = await changeIdentities(id, (ids) => {
      if (ids.includes(identity)) return undefined;
      if (ids.length >= MAX_IDENTITIES) throw new DoormanError("invalid", `at most ${MAX_IDENTITIES} identities`);
      return [...ids, identity];
    }).catch(async (e) => {
      if (!mine) await unlink("IDENTITY", identity, id);
      throw e;
    });
    await keepListed(id, identity); // a remove running alongside may have deleted the link after we checked it
    if (added) log("team.identity_linked", { by: id, principal: id, provider: providerOf(identity) });
  }

  /**
   * Restores the rule that the list names only identities that sign the person in, after a link and a remove of the
   * same identity overlap. Each side calls it after its last write (the link after writing the list, the remove
   * after deleting the `IDENTITY` item), so at least one of them sees the other's write. If the identity is listed
   * but its item is gone, the item is written again, which reads as "removed, then linked". If someone else took it
   * meanwhile, it comes off the list instead.
   */
  async function keepListed(id: string, identity: string) {
    const item = await store.get("PRINCIPAL", id);
    if (!item || !strings(item.identities).includes(identity)) return;
    if ((await store.get("IDENTITY", identity))?.principalId === id) return;
    if (await link("IDENTITY", identity, id)) return;
    await changeIdentities(id, (ids) => (ids.includes(identity) ? ids.filter((i) => i !== identity) : undefined));
  }

  /**
   * Rewrites a principal's identity list with `change` (undefined: nothing to change), conditional on the list's
   * revision, re-reading and retrying when another write got there first. Returns whether it wrote.
   */
  async function changeIdentities(id: string, change: (ids: string[], item: Item) => string[] | undefined) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const item = await store.get("PRINCIPAL", id);
      if (!item) throw new DoormanError("not_found", "no such member");
      const next = change(strings(item.identities), item);
      if (!next) return false;
      const rev = item.identitiesRev;
      const cond = typeof rev === "string" ? { equals: { field: "identitiesRev", value: rev } } : { lacks: "identitiesRev" };
      if (await store.update("PRINCIPAL", id, { identities: next.sort(), identitiesRev: randomUUID() }, cond)) return true;
    }
    throw new DoormanError("conflict", "the member changed meanwhile: try again");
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
    const name = checkName(input.name);
    const rm = await currentRoles();
    for (const r of input.roles) {
      if (!own(rm, r) || r === ADMIN_ROLE) throw new DoormanError("invalid", `unknown role: ${r}`);
    }
    const id = randomUUID();
    const key = TEST_KEY_PREFIX + token();
    await withName(name, { id }, async () => {
      await store.put({ pk: "KEY", sk: sha(key), principalId: id, createdAt: now() });
      await store.put({ pk: "PRINCIPAL", sk: id, kind: "test", name, roles: [...new Set(input.roles)].sort(), keyHash: sha(key), createdAt: now() });
    });
    log("team.test_created", { principal: id, name });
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
    const rm = await currentRoles();
    const items = await store.query("PRINCIPAL");
    return items
      .filter((i) => !revokedAdmin(i))
      .map((i) => member(actor, toPrincipal(i, rm)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Adds a person who signs in by phone, by linked identities (e.g. `github:12345`), or both. */
  async function addPerson(
    actor: Principal | null | undefined,
    input: { phone?: string; identities?: string[]; name: string; roles: string[] },
  ) {
    requireTeam(actor);
    const phone = input.phone === undefined || input.phone === "" ? undefined : parsePhone(input.phone);
    if (input.phone && !phone) throw new DoormanError("invalid", "not a valid phone number");
    const identities = [...new Set(input.identities ?? [])];
    if (identities.some((i) => !parseIdentity(i))) throw new DoormanError("invalid", "not a valid identity");
    if (identities.length > MAX_IDENTITIES) throw new DoormanError("invalid", `at most ${MAX_IDENTITIES} identities`);
    if (!phone && identities.length === 0) throw new DoormanError("invalid", "a phone number or an identity is needed");
    const name = checkName(input.name);
    const rm = await currentRoles();
    const rs = grantable(actor, input.roles, rm);
    if (phone && admins.has(phone)) throw new DoormanError("conflict", "that number is already on the team");
    const id = randomUUID();
    await withName(name, { id, phone }, () =>
      store.put({
        pk: "PRINCIPAL",
        sk: id,
        kind: "person",
        name,
        ...(phone && { phone }),
        ...(identities.length > 0 && { identities: identities.sort() }),
        roles: rs,
        createdAt: now(),
        createdBy: actor.id,
      }),
    );
    // Principal first, then its links; undo them all if any is taken or fails, so the name is free for a retry.
    const links: ["PHONE" | "IDENTITY", string][] = [
      ...(phone ? [["PHONE", phone] as ["PHONE", string]] : []),
      ...identities.map((i) => ["IDENTITY", i] as ["IDENTITY", string]),
    ];
    try {
      for (const [pk, key] of links) {
        if (!(await link(pk, key, id))) {
          throw new DoormanError("conflict", pk === "PHONE" ? "that number is already on the team" : "that identity is already on the team");
        }
      }
    } catch (e) {
      await Promise.allSettled(links.map(([pk, key]) => unlink(pk, key, id))); // only links to this principal
      await store.delete("PRINCIPAL", id).catch(() => undefined); // report the first error, not this one
      throw e;
    }
    log("team.added", { by: actor.id, principal: id, name, roles: rs, providers: identities.map(providerOf) });
    return member(actor, (await loadPrincipal(id, rm))?.principal as Principal);
  }

  async function updateMember(actor: Principal | null | undefined, id: string, input: { name?: string; roles?: string[] }) {
    requireTeam(actor);
    const rm = await currentRoles();
    const { item: before } = await editableTarget(actor, id, rm);
    if (input.name === undefined && input.roles === undefined) {
      throw new DoormanError("invalid", "nothing to change: send name or roles");
    }
    const fields: Record<string, unknown> = {};
    // A form may send the current name along with new roles. Leave it alone: it may predate the rules for names, and
    // writing it back could undo a rename made meanwhile.
    const renamed = input.name !== undefined && input.name !== before.name;
    if (renamed) fields.name = checkName(input.name);
    if (input.roles !== undefined) fields.roles = grantable(actor, input.roles, rm);
    if (Object.keys(fields).length === 0) return member(actor, toPrincipal(before, rm));
    const save = () => store.update("PRINCIPAL", id, fields);
    const phone = typeof before.phone === "string" ? before.phone : undefined;
    const saved = renamed ? await withName(String(fields.name), { id, phone }, save) : await save();
    if (!saved) throw new DoormanError("not_found", "no such member");
    log("team.changed", {
      by: actor.id,
      principal: id,
      ...(renamed && { fromName: before.name, name: fields.name }),
      ...(fields.roles !== undefined && { from: strings(before.roles), roles: fields.roles }),
    });
    return member(actor, (await loadPrincipal(id))?.principal as Principal);
  }

  /**
   * Changes your own name. Only people (not test principals or devices); admins included, since nobody else can
   * change them. Roles aren't changed here: they stay with whoever can grant them.
   */
  async function updateProfile(actor: Principal | null | undefined, input: { name: string }): Promise<Principal> {
    if (actor?.kind !== "person") throw new DoormanError("forbidden", "not allowed");
    const name = checkName(input.name);
    // `actor` may be out of date: a removed admin's item still exists, but only loadPrincipal knows they're gone.
    const gone = () => new DoormanError("not_found", "no such member");
    const before = (await loadPrincipal(actor.id))?.principal;
    if (!before) throw gone();
    if (name === before.name) return before;
    if (!(await withName(name, before, () => store.update("PRINCIPAL", actor.id, { name })))) throw gone();
    log("profile.changed", { by: actor.id, principal: actor.id, fromName: before.name, name });
    const after = await loadPrincipal(actor.id);
    if (!after) throw gone();
    return after.principal;
  }

  /**
   * Unlinks an identity: from yourself, or from a member you can change. Refused when it's their only way to sign
   * in (no phone and no other identity): remove the member instead. Signs them out everywhere, as sessions don't
   * record which identity started them.
   */
  async function removeIdentity(actor: Principal | null | undefined, id: string, identity: string) {
    if (!actor) throw new DoormanError("forbidden", "not allowed");
    let t: Awaited<ReturnType<typeof loadPrincipal>>;
    if (actor.id === id) t = await loadPrincipal(id);
    else {
      requireTeam(actor);
      t = await editableTarget(actor, id);
    }
    if (!t) throw new DoormanError("not_found", "no such member");
    const linked = (await store.get("IDENTITY", String(identity)))?.principalId === id;
    // The list first, conditionally, with the "only way in" check inside the same write: of two removes at once,
    // the second re-reads and sees the first. Then the link. A link left behind by a failure in between (or by an
    // add that didn't finish) isn't listed but still counts here, so a retry removes it.
    await changeIdentities(id, (ids, item) => {
      if (!ids.includes(identity)) {
        if (linked) return undefined;
        throw new DoormanError("not_found", "no such identity");
      }
      if (typeof item.phone !== "string" && ids.length === 1) throw new DoormanError("conflict", "that's their only way to sign in");
      return ids.filter((i) => i !== identity);
    });
    await unlink("IDENTITY", identity, id);
    await keepListed(id, identity); // a link running alongside may have put it back on the list
    // Sessions don't record how they began, so end all of theirs: one the identity started (perhaps by someone who
    // took over that account) mustn't outlive the link.
    await store.update("PRINCIPAL", id, { signedOutAt: now() });
    log("team.identity_unlinked", { by: actor.id, principal: id, provider: providerOf(identity) });
    return member(actor, (await loadPrincipal(id))?.principal as Principal);
  }

  /**
   * Removes a member. Their sessions and API key stop working at once. Devices they paired are members of their own
   * and stay, unless `devices` is true: then those go too, with any that those devices paired. If you can't remove
   * one of them, nothing is removed.
   */
  async function removeMember(actor: Principal | null | undefined, id: string, opts: { devices?: boolean } = {}) {
    requireTeam(actor);
    const { item, principal } = await editableTarget(actor, id);
    if (opts.devices === true) {
      // Before the member: if a delete fails, the member is still there and a retry removes the rest.
      for (const d of await pairedDevices(actor, id)) {
        await store.delete("PRINCIPAL", d.id);
        log("team.removed", { by: actor.id, principal: d.id, name: d.name });
      }
    }
    // Links first: if a later write fails, what's left is a principal that can't sign in and can be removed again.
    if (principal.phone) await unlink("PHONE", principal.phone, id);
    for (const identity of strings(item.identities)) await unlink("IDENTITY", identity, id);
    if (typeof item.keyHash === "string") await store.delete("KEY", item.keyHash);
    await store.delete("PRINCIPAL", id);
    log("team.removed", { by: actor.id, principal: id, name: principal.name });
  }

  /** The devices `id` paired, and those that they paired in turn. Throws if `actor` can't remove them all. */
  async function pairedDevices(actor: Principal, id: string): Promise<Principal[]> {
    const rm = await currentRoles();
    const all = (await store.query("PRINCIPAL")).filter((i) => i.kind === "device").map((i) => toPrincipal(i, rm));
    const from = new Set([id]);
    // A Set's loop also visits what's added during it, so this follows every chain.
    for (const by of from) for (const d of all) if (d.pairedBy === by) from.add(d.id);
    from.delete(id);
    const found = all.filter((d) => from.has(d.id));
    const refused = found.find((d) => !outranks(actor, d));
    if (refused) throw new DoormanError("forbidden", `you can't remove a device they paired: ${refused.name}`);
    return found;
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

  // ---------- managed roles (with a permissions catalog) ----------

  function requireRolesPermission(actor: Principal | null | undefined): asserts actor is Principal {
    if (!can(actor, ROLES_EDIT_PERMISSION)) throw new DoormanError("forbidden", "not allowed");
  }

  function requireManaged() {
    if (!managed) throw new DoormanError("not_found", "this app's roles are fixed in code");
  }

  function checkRolePermissions(input: unknown): string[] {
    if (!Array.isArray(input) || input.some((p) => typeof p !== "string")) {
      throw new DoormanError("invalid", "permissions must be a list");
    }
    const unknown = (input as string[]).find((p) => p !== "*" && !own(catalog, p));
    if (unknown !== undefined) throw new DoormanError("invalid", `unknown permission: ${unknown}`);
    return [...new Set(input as string[])].sort();
  }

  const roleView = (actor: Principal, name: string, permissions: string[], members: number): ManagedRole => ({
    name,
    permissions,
    members,
    source: inCode(name) ? "code" : "table",
    editable: !inCode(name) && can(actor, ROLES_EDIT_PERMISSION),
  });

  /** A run-time role, for a change or delete. Code roles (and "admin") are refused. */
  async function tableRole(name: string) {
    if (typeof name === "string" && inCode(name)) {
      throw new DoormanError("forbidden", "this role is defined in the app's code: change it there");
    }
    const cur = await store.get("ROLE", String(name));
    if (!cur) throw new DoormanError("not_found", "no such role");
    return cur;
  }

  /** Principals holding each role (configured admins' built-in role aside). */
  async function roleHolders(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const i of await store.query("PRINCIPAL")) {
      if (revokedAdmin(i)) continue;
      for (const r of new Set(strings(i.roles))) counts.set(r, (counts.get(r) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * The roles (not "admin") and the permission catalog. For anyone with `doorman.roles.view` or `.edit`, or
   * `doorman.team` or `doorman.pair` (whose screens offer roles to grant).
   */
  async function listRoles(actor: Principal | null | undefined): Promise<{ roles: ManagedRole[]; catalog: PermissionCatalog }> {
    requireManaged();
    if (!actor || ![ROLES_VIEW_PERMISSION, ROLES_EDIT_PERMISSION, TEAM_PERMISSION, PAIR_PERMISSION].some((p) => can(actor, p))) {
      throw new DoormanError("forbidden", "not allowed");
    }
    const rm = await currentRoles();
    const counts = await roleHolders();
    const list = Object.keys(rm)
      .filter((r) => r !== ADMIN_ROLE)
      .sort()
      .map((r) => roleView(actor, r, [...rm[r]], counts.get(r) ?? 0));
    return { roles: list, catalog: { ...catalog } };
  }

  /** Creates a role. You need `doorman.roles.edit`. */
  async function createRole(actor: Principal | null | undefined, input: { name: string; permissions: string[] }) {
    requireManaged();
    requireRolesPermission(actor);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!ROLE_NAME_RE.test(name)) throw new DoormanError("invalid", 'role names are 1-40 of a-z, 0-9, ".", "_", "-"');
    if (inCode(name)) throw new DoormanError("conflict", "that role already exists");
    // A name some members still hold (a role since removed from code, or a grant that raced a delete) would give
    // them the new role's permissions without anyone granting it.
    const held = (await roleHolders()).get(name) ?? 0;
    if (held > 0) {
      throw new DoormanError("conflict", `${held} member${held === 1 ? " still holds" : "s still hold"} a role by that name: change their roles first`);
    }
    const permissions = checkRolePermissions(input.permissions);
    const item = { pk: "ROLE", sk: name, permissions, rev: randomUUID(), createdAt: now(), createdBy: actor.id };
    if (!(await store.put(item, { ifAbsent: true }))) throw new DoormanError("conflict", "that role already exists");
    log("role.created", { by: actor.id, role: name, permissions });
    return roleView(actor, name, permissions, 0);
  }

  /**
   * Replaces a run-time role's permissions. You need `doorman.roles.edit`. Takes effect on each holder's next
   * request, whoever they are: role editors are trusted, so the rank rule for team changes doesn't apply here.
   */
  async function updateRole(actor: Principal | null | undefined, name: string, input: { permissions: string[] }) {
    requireManaged();
    requireRolesPermission(actor);
    const permissions = checkRolePermissions(input.permissions);
    const cur = await tableRole(name);
    // Only if nobody changed it since we read it, so neither of two editors silently overwrites the other.
    const ok = await store.update(
      "ROLE",
      cur.sk,
      { permissions, rev: randomUUID(), updatedAt: now(), updatedBy: actor.id },
      { equals: { field: "rev", value: String(cur.rev) } },
    );
    if (!ok) throw new DoormanError("conflict", "the role changed meanwhile: reload and try again");
    log("role.changed", { by: actor.id, role: cur.sk, from: effective(cur.permissions), permissions });
    return roleView(actor, cur.sk, permissions, (await roleHolders()).get(cur.sk) ?? 0);
  }

  /** Deletes a run-time role nobody holds. You need `doorman.roles.edit`. */
  async function deleteRole(actor: Principal | null | undefined, name: string) {
    requireManaged();
    requireRolesPermission(actor);
    const cur = await tableRole(name);
    const held = (await roleHolders()).get(cur.sk) ?? 0;
    if (held > 0) throw new DoormanError("conflict", `${held} member${held === 1 ? " holds" : "s hold"} this role`);
    if (!(await store.delete("ROLE", cur.sk, { equals: { field: "rev", value: String(cur.rev) } }))) {
      throw new DoormanError("conflict", "the role changed meanwhile: reload and try again");
    }
    log("role.deleted", { by: actor.id, role: cur.sk, permissions: effective(cur.permissions) });
  }

  // ---------- device pairing ----------
  // The device asks for a code and shows it; someone signed in with `doorman.pair` enters it and picks the device's name
  // and roles; the device, polling with its private token, then gets its own long-lived session.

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

  /**
   * Approves a device's code, giving it a name and roles. You need `doorman.pair`. Without `doorman.team` you can't
   * give it a role that pairs, or a device could go on adding devices after whoever paired it has left.
   *
   * With `replace`, a device already using the name is removed, if you paired it or manage the team (and it has no
   * permissions you lack). An approval its device never collected is replaced that way without asking.
   */
  async function approvePairing(
    actor: Principal | null | undefined,
    code: string,
    input: { name: string; roles: string[]; replace?: boolean },
  ) {
    if (!actor || !can(actor, PAIR_PERMISSION)) throw new DoormanError("forbidden", "not allowed");
    const name = checkName(input.name);
    const rm = await currentRoles();
    const rs = grantable(actor, input.roles, rm);
    if (!can(actor, TEAM_PERMISSION) && holds(permissionsOf(rs, rm), PAIR_PERMISSION)) {
      throw new DoormanError("forbidden", "only someone who manages the team can give a device a role that pairs devices");
    }
    const key = pairKey(String(code));
    const pending = await store.get("PAIR", key);
    if (!pending || pending.principalId) throw new DoormanError("not_found", "that code has expired");
    const id = randomUUID();
    const uncollected = (i: Item) => i.expires !== undefined;
    const replace = (i: Item) =>
      i.kind === "device" &&
      (input.replace === true || uncollected(i)) &&
      (i.createdBy === actor.id || can(actor, TEAM_PERMISSION)) &&
      outranks(actor, toPrincipal(i, rm));
    const replaced = await withName(name, { id, replace }, async (holders) => {
      for (const i of holders) {
        // Without `replace`, only if it's still uncollected: the device may be collecting its session right now.
        const gone = await store.delete("PRINCIPAL", i.sk, input.replace === true ? undefined : { has: "expires" });
        if (!gone && input.replace !== true) throw new DoormanError("conflict", "that name is already on the team");
        log("team.removed", { by: actor.id, principal: i.sk, name: i.name });
      }
      // Expires with the code, until the device collects its session: an approval nobody collects leaves nothing.
      const item = { pk: "PRINCIPAL", sk: id, kind: "device", name, roles: rs, createdAt: now(), createdBy: actor.id };
      await store.put({ ...item, expires: pending.expires });
      return holders.map((i) => i.sk);
    });
    // Only the first approval wins; a second manager approving at the same moment gets "expired" and leaves nothing.
    if (!(await store.update("PAIR", key, { principalId: id }, { lacks: "principalId" }))) {
      await store.delete("PRINCIPAL", id);
      throw new DoormanError("not_found", "that code has expired");
    }
    log("team.device_paired", { by: actor.id, principal: id, name, roles: rs, ...(replaced.length > 0 && { replaced }) });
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
    const session = await createSession(p.principal);
    // Collected: the device stays on the team from now on. False if it was removed or replaced meanwhile.
    if (!(await store.update("PRINCIPAL", p.principal.id, { expires: undefined }))) return { status: "expired" };
    return { status: "approved", session, principal: p.principal };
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
    updateProfile,
    removeMember,
    signOutEverywhere,
    startPairing,
    approvePairing,
    pairingStatus,
    signInWith,
    linkIdentity,
    removeIdentity,
    listRoles,
    createRole,
    updateRole,
    deleteRole,
    /** The roles an app declared in code, plus "admin". With managed roles, `listRoles` adds the run-time ones. */
    roles: Object.freeze({ ...roles }),
    /** True when a permissions catalog turned on managed roles. */
    managedRoles: managed,
    /** The permission catalog (empty without managed roles). */
    catalog: Object.freeze({ ...catalog }),
    testSignIn,
  };
}
