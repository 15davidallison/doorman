// Browser side: thin fetch wrappers over the routes in hono.ts. No UI: apps draw their own screens.

import type { ManagedRole, PermissionCatalog, PrincipalKind, TeamMember } from "./doorman.ts";

export interface SignedIn {
  id: string;
  kind: PrincipalKind;
  name: string;
  roles: string[];
  permissions: string[];
}

/** A refused call. `error` is the API's code, e.g. "invalid_code", "rate_limited", "forbidden". */
export class DoormanRequestError extends Error {
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string, message?: string) {
    super(message ?? error);
    this.name = "DoormanRequestError";
    this.status = status;
    this.error = error;
  }
}

export type DoormanClient = ReturnType<typeof doormanClient>;

/** `base` is where the app mounted the routes, e.g. "/api/auth". */
export function doormanClient(base: string, http: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await http(`${base}${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new DoormanRequestError(r.status, String(data.error ?? "error"), data.message as string | undefined);
    return data as T;
  }
  const enc = encodeURIComponent;

  return {
    /** The signed-in principal, or null. */
    async me(): Promise<SignedIn | null> {
      try {
        return (await call<{ principal: SignedIn }>("GET", "/me")).principal;
      } catch (e) {
        if (e instanceof DoormanRequestError && e.status === 401) return null;
        throw e;
      }
    },
    /** Changes your own name (people only). Returns the signed-in principal as `me()` does. */
    updateMe: async (input: { name: string }) => (await call<{ principal: SignedIn }>("PATCH", "/me", input)).principal,
    /** `consentVersion`: the version of the consent notice the screen shows (required when the app sets `consent`). */
    start: (phone: string, opts: { consentVersion?: string } = {}) =>
      call<{ ok: true }>("POST", "/start", { phone, consentVersion: opts.consentVersion }),
    check: async (phone: string, code: string) =>
      (await call<{ principal: SignedIn }>("POST", "/check", { phone, code })).principal,
    signOut: () => call<{ ok: true }>("POST", "/sign-out"),

    team: {
      list: async () => (await call<{ team: TeamMember[] }>("GET", "/team")).team,
      /** A phone number, identities (e.g. `github:12345`), or both. */
      add: async (input: { phone?: string; identities?: string[]; name: string; roles: string[] }) =>
        (await call<{ member: TeamMember }>("POST", "/team", input)).member,
      update: async (id: string, input: { name?: string; roles?: string[] }) =>
        (await call<{ member: TeamMember }>("PATCH", `/team/${enc(id)}`, input)).member,
      /** `devices: true` also removes the devices they paired (those whose `pairedBy` is their ID). */
      remove: (id: string, opts: { devices?: boolean } = {}) =>
        call<{ ok: true }>("DELETE", `/team/${enc(id)}${opts.devices === true ? "?devices=true" : ""}`),
      signOutEverywhere: (id: string) => call<{ ok: true }>("POST", `/team/${enc(id)}/sign-out`),
      removeIdentity: async (id: string, identity: string) =>
        (await call<{ member: TeamMember }>("DELETE", `/team/${enc(id)}/identities/${enc(identity)}`)).member,
    },

    /** Managed roles (apps with a permissions catalog). */
    roles: {
      list: () => call<{ roles: ManagedRole[]; catalog: PermissionCatalog }>("GET", "/roles"),
      create: async (input: { name: string; permissions: string[] }) =>
        (await call<{ role: ManagedRole }>("POST", "/roles", input)).role,
      update: async (name: string, input: { permissions: string[] }) =>
        (await call<{ role: ManagedRole }>("PATCH", `/roles/${enc(name)}`, input)).role,
      remove: (name: string) => call<{ ok: true }>("DELETE", `/roles/${enc(name)}`),
    },

    pair: {
      /** Device side: a code to show to a manager. */
      start: () => call<{ code: string; expiresInS: number }>("POST", "/pair"),
      /** Device side: poll every few seconds until "approved" (now signed in) or "expired". */
      status: (code: string) =>
        call<{ status: "pending" | "expired" | "approved"; principal?: SignedIn }>("GET", `/pair/${enc(code)}`),
      /** The side of whoever pairs it. `replace: true` removes the device already using the name (yours, or any if you manage the team). */
      approve: async (code: string, input: { name: string; roles: string[]; replace?: boolean }) =>
        (await call<{ member: TeamMember }>("POST", `/pair/${enc(code)}/approve`, input)).member,
    },
  };
}
