// React hooks over doormanClient. State only: the app draws every screen.

import { useCallback, useEffect, useState } from "react";
import { type DoormanClient, DoormanRequestError, type SignedIn } from "./client.ts";
import type { ManagedRole, PermissionCatalog, TeamMember } from "./doorman.ts";

const errorOf = (e: unknown) => (e instanceof DoormanRequestError ? e.error : "network");

/** Wraps a changing call: records its error, or reloads the list after it. Resolves to whether it worked. */
const changer =
  (setError: (e: string | null) => void, refresh: () => Promise<void>) =>
  <A extends unknown[]>(fn: (...a: A) => Promise<unknown>) =>
  async (...a: A) => {
    try {
      await fn(...a);
      setError(null);
    } catch (e) {
      setError(errorOf(e));
      return false;
    }
    await refresh();
    return true;
  };

/** The signed-in principal. `principal` is undefined while loading and null when signed out. */
export function useDoorman(client: DoormanClient) {
  const [principal, setPrincipal] = useState<SignedIn | null | undefined>(undefined);
  const refresh = useCallback(async () => setPrincipal(await client.me().catch(() => null)), [client]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const signOut = useCallback(async () => {
    await client.signOut();
    setPrincipal(null);
  }, [client]);
  const can = useCallback(
    (perm: string) => !!principal && (principal.permissions.includes("*") || principal.permissions.includes(perm)),
    [principal],
  );
  return { principal, refresh, signOut, can, setPrincipal };
}

/**
 * The two-step phone sign-in. Nothing submits on its own: call `start` and `check` from the form's submit.
 * `error` is an API code ("invalid_phone", "invalid_code", "rate_limited", "unavailable", "consent_required") or
 * "network". Pass `consentVersion`, the version of the consent notice your phone form shows, when the app sets one.
 */
export function useSignIn(client: DoormanClient, onSignedIn: (p: SignedIn) => void, opts: { consentVersion?: string } = {}) {
  const [step, setStep] = useState<"phone" | "code">("phone");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
    }
  };

  return {
    step,
    phone,
    busy,
    error,
    start: (p: string) =>
      run(async () => {
        await client.start(p, { consentVersion: opts.consentVersion });
        setPhone(p);
        setStep("code");
      }),
    check: (code: string) => run(async () => onSignedIn(await client.check(phone, code))),
    /** Send another code to the same number. */
    resend: () => run(async () => void (await client.start(phone, { consentVersion: opts.consentVersion }))),
    back: () => {
      setStep("phone");
      setError(null);
    },
  };
}

/** The team list and the calls that change it. Each change reloads the list. */
export function useTeam(client: DoormanClient) {
  const [team, setTeam] = useState<TeamMember[] | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setTeam(await client.team.list());
      setError(null);
    } catch (e) {
      setError(errorOf(e));
    }
  }, [client]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = changer(setError, refresh);

  return {
    team,
    error,
    refresh,
    add: act(client.team.add),
    update: act(client.team.update),
    remove: act(client.team.remove),
    signOutEverywhere: act(client.team.signOutEverywhere),
    removeIdentity: act(client.team.removeIdentity),
    approvePairing: act(client.pair.approve),
  };
}

/**
 * Managed roles and the permission catalog (apps with a permissions catalog), and the calls that change them. Each
 * change reloads the list. `roles` is undefined until loaded; each role says whether the viewer may edit it.
 */
export function useRoles(client: DoormanClient) {
  const [roles, setRoles] = useState<ManagedRole[] | undefined>(undefined);
  const [catalog, setCatalog] = useState<PermissionCatalog | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const r = await client.roles.list();
      setRoles(r.roles);
      setCatalog(r.catalog);
      setError(null);
    } catch (e) {
      setError(errorOf(e));
    }
  }, [client]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = changer(setError, refresh);

  return {
    roles,
    catalog,
    error,
    refresh,
    create: act(client.roles.create),
    update: act(client.roles.update),
    remove: act(client.roles.remove),
  };
}
