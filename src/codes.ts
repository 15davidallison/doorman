// Who makes, sends and checks sign-in codes. doorman never sees a real code: the provider does.

export interface CodeProvider {
  /** "fixed" providers need `testSignIn: true`. */
  readonly kind: "fixed" | "real";
  /**
   * Sends a code to `phone` (E.164). Throws CodeProviderError when it can't. Stops when `signal` aborts. May return
   * the provider's ID for the send (`ref`), which doorman keeps with the consent record.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: providers written for v0.2 declare Promise<void>, and still fit
  send(phone: string, signal?: AbortSignal): Promise<void | { ref?: string }>;
  /** True when `code` is the current code for `phone`. Stops when `signal` aborts. */
  check(phone: string, code: string, signal?: AbortSignal): Promise<boolean>;
}

export class CodeProviderError extends Error {
  /**
   * "rate_limited": the provider refused because of its own limits. "opted_out": the recipient has opted out of
   * texts (e.g. replied STOP), so the provider refused. "unavailable": anything else.
   */
  readonly reason: "rate_limited" | "opted_out" | "unavailable";
  /** True when the provider answered with a refusal, so nothing was sent. False when that's unknown (no answer). */
  readonly notSent: boolean;
  constructor(reason: CodeProviderError["reason"], message: string, notSent = false) {
    super(message);
    this.name = "CodeProviderError";
    this.reason = reason;
    this.notSent = notSent;
  }
}

/**
 * For local development and tests: sends nothing, and accepts `code` (6–10 digits) for every number on the team.
 * doorman accepts it only with `testSignIn: true`.
 */
export function fixedCode(code: string): CodeProvider {
  if (typeof code !== "string" || !/^\d{6,10}$/.test(code)) throw new Error("fixedCode: the code must be 6-10 digits");
  return {
    kind: "fixed",
    async send() {},
    async check(_phone, given) {
      return given === code;
    },
  };
}

export interface TwilioVerifyOptions {
  /** API key SID (starts with "SK"). Use a key, not the account's auth token. */
  apiKeySid: string;
  apiKeySecret: string;
  /** Verify service SID (starts with "VA"). */
  serviceSid: string;
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
}

/**
 * Twilio Verify over its REST API (no SDK): Twilio makes the code, texts it, expires it and checks it.
 * https://www.twilio.com/docs/verify/api
 */
/** Twilio's error for a recipient who has opted out of texts. https://www.twilio.com/docs/api/errors/21610 */
const OPTED_OUT = 21610;

export function twilioVerify(opts: TwilioVerifyOptions): CodeProvider {
  const http = opts.fetch ?? fetch;
  const base = `https://verify.twilio.com/v2/Services/${encodeURIComponent(opts.serviceSid)}`;
  const auth = `Basic ${Buffer.from(`${opts.apiKeySid}:${opts.apiKeySecret}`).toString("base64")}`;

  const post = (path: string, form: Record<string, string>, signal?: AbortSignal) =>
    http(`${base}/${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });

  const fail = async (r: Response, what: string): Promise<never> => {
    // Twilio's error body carries a numeric code and a message; never the code or anything secret.
    const body = (await r.json().catch(() => ({}))) as { code?: number; message?: string };
    const detail = `${what}: HTTP ${r.status}${body.code ? ` (Twilio ${body.code})` : ""}`;
    // 21610: the recipient replied STOP (or another opt-out keyword) and Twilio blocks texts to them.
    const reason = body.code === OPTED_OUT ? "opted_out" : r.status === 429 ? "rate_limited" : "unavailable";
    throw new CodeProviderError(reason, detail, true);
  };

  return {
    kind: "real",
    async send(phone, signal) {
      let r: Response;
      try {
        r = await post("Verifications", { To: phone, Channel: "sms" }, signal);
      } catch (e) {
        throw new CodeProviderError("unavailable", `send: ${(e as Error).name}`);
      }
      if (!r.ok) await fail(r, "send");
      const body = (await r.json().catch(() => ({}))) as { sid?: unknown };
      return typeof body.sid === "string" ? { ref: body.sid } : {};
    },
    async check(phone, code, signal) {
      let r: Response;
      try {
        r = await post("VerificationCheck", { To: phone, Code: code }, signal);
      } catch (e) {
        throw new CodeProviderError("unavailable", `check: ${(e as Error).name}`);
      }
      // 404: no pending verification for this number (never sent, expired, or already approved).
      if (r.status === 404) return false;
      if (!r.ok) await fail(r, "check");
      const body = (await r.json()) as { status?: string };
      return body.status === "approved";
    },
  };
}
