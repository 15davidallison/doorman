import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CodeProviderError, fixedCode, twilioVerify, usPhone } from "../src/index.ts";

type Call = { url: string; auth: string; form: Record<string, string> };

function fakeFetch(respond: (url: string) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init.headers).get("authorization") ?? "",
      form: Object.fromEntries(init.body as URLSearchParams),
    });
    return respond(url);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const opts = { apiKeySid: "SKexample", apiKeySecret: "example-secret", serviceSid: "VAexample" };

describe("twilioVerify", () => {
  test("starts a verification by SMS with API key auth", async () => {
    const { f, calls } = fakeFetch(() => json(201, { status: "pending" }));
    await twilioVerify({ ...opts, fetch: f }).send("+12025550100");
    assert.equal(calls[0].url, "https://verify.twilio.com/v2/Services/VAexample/Verifications");
    assert.equal(calls[0].auth, `Basic ${Buffer.from("SKexample:example-secret").toString("base64")}`);
    assert.deepEqual(calls[0].form, { To: "+12025550100", Channel: "sms" });
  });

  test("a check is approved only when Twilio says so", async () => {
    const approved = fakeFetch(() => json(200, { status: "approved" }));
    assert.equal(await twilioVerify({ ...opts, fetch: approved.f }).check("+12025550100", "123456"), true);
    assert.equal(approved.calls[0].url, "https://verify.twilio.com/v2/Services/VAexample/VerificationCheck");
    assert.deepEqual(approved.calls[0].form, { To: "+12025550100", Code: "123456" });

    const pending = fakeFetch(() => json(200, { status: "pending" }));
    assert.equal(await twilioVerify({ ...opts, fetch: pending.f }).check("+12025550100", "000000"), false);

    const none = fakeFetch(() => json(404, { code: 20404 }));
    assert.equal(await twilioVerify({ ...opts, fetch: none.f }).check("+12025550100", "123456"), false);
  });

  test("returns the verification's SID as the send's ref", async () => {
    const { f } = fakeFetch(() => json(201, { sid: "VEexample", status: "pending" }));
    assert.deepEqual(await twilioVerify({ ...opts, fetch: f }).send("+12025550100"), { ref: "VEexample" });
  });

  test("an opted-out recipient (Twilio 21610) is its own refusal", async () => {
    const stopped = fakeFetch(() => json(400, { code: 21610, message: "Attempt to send to unsubscribed recipient" }));
    await assert.rejects(twilioVerify({ ...opts, fetch: stopped.f }).send("+12025550100"), { reason: "opted_out", notSent: true });
  });

  test("maps Twilio's refusals", async () => {
    const limited = fakeFetch(() => json(429, { code: 60203, message: "Max send attempts reached" }));
    await assert.rejects(twilioVerify({ ...opts, fetch: limited.f }).send("+12025550100"), (e: unknown) => {
      assert.ok(e instanceof CodeProviderError);
      assert.equal(e.reason, "rate_limited");
      assert.match(e.message, /60203/);
      return true;
    });
    const down = fakeFetch(() => json(500, {}));
    await assert.rejects(twilioVerify({ ...opts, fetch: down.f }).send("+12025550100"), { reason: "unavailable" });
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await assert.rejects(twilioVerify({ ...opts, fetch: offline }).check("+12025550100", "1"), { reason: "unavailable" });
  });

  test("never puts the key secret in an error", async () => {
    const { f } = fakeFetch(() => json(401, { code: 20003, message: "Authenticate" }));
    await assert.rejects(twilioVerify({ ...opts, fetch: f }).send("+12025550100"), (e: Error) => !e.message.includes("example-secret"));
  });
});

test("fixedCode accepts only its code", async () => {
  const p = fixedCode("123456");
  assert.equal(p.kind, "fixed");
  assert.equal(await p.check("+12025550100", "123456"), true);
  assert.equal(await p.check("+12025550100", "654321"), false);
});

test("usPhone", () => {
  for (const ok of ["2025550100", "(202) 555-0100", "+1 202 555 0100", "1-202-555-0100", "202.555.0100"]) {
    assert.equal(usPhone(ok), "+12025550100", ok);
  }
  for (const bad of ["", "555-0100", "0025550100", "2021550100", "+44 20 7946 0000", "202555010a", "2".repeat(40)]) {
    assert.equal(usPhone(bad), undefined, bad);
  }
});

test("fixedCode needs an explicit code of 6-10 digits", () => {
  assert.throws(() => fixedCode(undefined as unknown as string), /6-10 digits/);
  assert.throws(() => fixedCode("1234"), /6-10 digits/);
});

test("twilioVerify marks refusals as not sent, and lack of an answer as unknown", async () => {
  const refused = fakeFetch(() => json(400, { code: 60200 }));
  await assert.rejects(twilioVerify({ ...opts, fetch: refused.f }).send("+12025550100"), { notSent: true });
  const offline = (async () => {
    throw new DOMException("timed out", "TimeoutError");
  }) as unknown as typeof fetch;
  await assert.rejects(twilioVerify({ ...opts, fetch: offline }).send("+12025550100"), { notSent: false });
});
