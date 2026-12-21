import { type CodeProvider, createDoorman, type DoormanOptions, fixedCode, MemoryStore } from "../src/index.ts";

// Example numbers only (555-01xx is reserved for fiction).
export const ADMIN = "+12025550100";
export const OWNER = "+12025550101";
export const STAFF = "+12025550102";
export const STRANGER = "+12025550199";
export const IP = "192.0.2.1";

/** The consent notice every test app shows, and the request context of a screen that shows it. */
export const CONSENT = {
  version: "2030-01-01",
  notice: "Message and data rates may apply. Terms and Privacy Policy",
  termsUrl: "/terms",
};
export const START = { consentVersion: CONSENT.version };

export const ROLES = {
  owner: ["doorman.team", "menu.edit", "hours.edit", "hot.press"],
  staff: ["hot.press", "menu.edit"],
  tablet: ["hot.press"],
};

/** A doorman on a memory store with a clock the test moves. */
export function setup(over: Partial<DoormanOptions> = {}) {
  const clock = { now: Date.UTC(2030, 0, 1) };
  const now = () => clock.now;
  const store = new MemoryStore(now);
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const d = createDoorman({
    store,
    codes: fixedCode("123456"),
    testSignIn: true,
    roles: ROLES,
    admins: [ADMIN],
    consent: CONSENT,
    log: (event, data) => events.push({ event, data }),
    now,
    minSignInMs: 0,
    ...over,
  });
  const tick = (ms: number) => {
    clock.now += ms;
  };
  return { d, store, clock, tick, events };
}

/** Signs `phone` in with the fixed code (moving the clock past the per-number limit first). */
export async function signIn(d: ReturnType<typeof setup>["d"], phone: string, tick: (ms: number) => void) {
  tick(31_000);
  const s = await d.startSignIn(phone, IP, START);
  if (!s.ok) throw new Error(`start failed: ${s.error}`);
  const r = await d.checkSignIn(phone, "123456", IP);
  if (!r.ok) throw new Error(`check failed: ${r.error}`);
  return r;
}

/** A provider that records what it was asked and accepts `code`. */
export function recordingProvider(code = "424242"): CodeProvider & { sent: string[] } {
  const sent: string[] = [];
  return {
    kind: "real",
    sent,
    async send(phone) {
      sent.push(phone);
    },
    async check(_phone, given) {
      return given === code;
    },
  };
}
