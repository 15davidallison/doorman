// Who makes, sends and checks sign-in codes. doorman never sees a real code: the provider does.

export interface CodeProvider {
  /** "fixed" providers are refused on production stages. */
  readonly kind: "fixed" | "real";
  /** Sends a code to `phone` (E.164). Throws CodeProviderError when it can't. */
  send(phone: string): Promise<void>;
  /** True when `code` is the current code for `phone`. */
  check(phone: string, code: string): Promise<boolean>;
}

export class CodeProviderError extends Error {
  /** "rate_limited": the provider refused because of its own limits. "unavailable": anything else. */
  readonly reason: "rate_limited" | "unavailable";
  constructor(reason: "rate_limited" | "unavailable", message: string) {
    super(message);
    this.name = "CodeProviderError";
    this.reason = reason;
  }
}

/** The code `fixedCode()` accepts unless told otherwise. */
export const FIXED_CODE = "123456";

/**
 * For non-production stages: sends nothing, and accepts one fixed code for every number. doorman refuses it when the
 * stage is production.
 */
export function fixedCode(code: string = FIXED_CODE): CodeProvider {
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
export function twilioVerify(opts: TwilioVerifyOptions): CodeProvider {
  const http = opts.fetch ?? fetch;
  const base = `https://verify.twilio.com/v2/Services/${encodeURIComponent(opts.serviceSid)}`;
  const auth = `Basic ${Buffer.from(`${opts.apiKeySid}:${opts.apiKeySecret}`).toString("base64")}`;

  const post = (path: string, form: Record<string, string>) =>
    http(`${base}/${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(8000),
    });

  const fail = async (r: Response, what: string): Promise<never> => {
    // Twilio's error body carries a numeric code and a message; never the code or anything secret.
    const body = (await r.json().catch(() => ({}))) as { code?: number; message?: string };
    const detail = `${what}: HTTP ${r.status}${body.code ? ` (Twilio ${body.code})` : ""}`;
    throw new CodeProviderError(r.status === 429 ? "rate_limited" : "unavailable", detail);
  };

  return {
    kind: "real",
    async send(phone) {
      let r: Response;
      try {
        r = await post("Verifications", { To: phone, Channel: "sms" });
      } catch (e) {
        throw new CodeProviderError("unavailable", `send: ${(e as Error).name}`);
      }
      if (!r.ok) await fail(r, "send");
    },
    async check(phone, code) {
      let r: Response;
      try {
        r = await post("VerificationCheck", { To: phone, Code: code });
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
