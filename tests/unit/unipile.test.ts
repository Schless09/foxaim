import { describe, expect, it, vi } from "vitest";
import { UnipileHttpClient } from "@/lib/unipile/client";
import { UnipileError } from "@/lib/unipile/errors";
import { signPayload, verifyUnipileSignature } from "@/lib/unipile/webhook-signature";

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const make = (fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) =>
  new UnipileHttpClient({ baseUrl: "https://api.unipile.com/v2/", apiKey: "k", fetch: fetchImpl, sleep: async () => {} });

describe("Unipile client", () => {
  it("sends the API key header and the verified v2 invitation body", async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const f = vi.fn(async (..._args: [string, RequestInit?]) => json(201, { object: "RelationRequest", type: "sent", id: "r1" }));
    await make(f).sendInvitation("acc_1", { userId: "ACoA1", message: "Hi" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.unipile.com/v2/acc_1/users/me/relation-requests");
    expect((init!.headers as Record<string, string>)["X-API-KEY"]).toBe("k");
    expect(JSON.parse(init!.body as string)).toEqual({ user_id: "ACoA1", message: "Hi" });
  });

  it("asks for the experience section only when requested", async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const f = vi.fn(async (..._args: [string, RequestInit?]) => json(200, { object: "UserProfile", id: "ACoA1" }));
    const c = make(f);
    await c.getUserProfile("acc_1", "jane", { withExperience: true });
    await c.getUserProfile("acc_1", "jane");
    const first = new URL(f.mock.calls[0][0]);
    const second = new URL(f.mock.calls[1][0]);
    expect(first.pathname).toBe("/v2/acc_1/users/jane");
    expect(first.searchParams.get("variant")).toBe("linkedin_classic");
    expect(first.searchParams.get("with_sections")).toBe("linkedin_experience");
    expect(second.searchParams.has("with_sections")).toBe(false);
  });

  it("uses users_ids and the inmail flag when starting chats", async () => {
    const f = vi.fn(async () => json(200, { object: "ChatStarted", chat_id: "c1", message_id: ["m1"] }));
    const r = await make(f).startChat("acc_1", { userId: "ACoA1", text: "Hello", inmail: true });
    expect(r).toEqual({ chat_id: "c1", message_id: "m1" });
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({
      text: "Hello", users_ids: "ACoA1", specifics: { linkedin: { classic: { inmail: true } } },
    });
  });

  it("builds hosted auth (new vs reconnect) per v2 schema", async () => {
    const f = vi.fn(async () => json(200, { object: "HostedAuthLink", link: "https://x" }));
    const c = make(f);
    await c.createHostedAuthLink({ redirectUri: "https://app/cb", state: "s", expiresOn: new Date("2027-01-01T00:00:00Z") });
    await c.createHostedAuthLink({ redirectUri: "https://app/cb", state: "s", expiresOn: new Date("2027-01-01T00:00:00Z"), reconnectAccountId: "acc_9" });
    const b1 = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    const b2 = JSON.parse((f.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(b1).toEqual({ providers: ["linkedin"], expires_on: "2027-01-01T00:00:00.000Z", redirect_uri: "https://app/cb", state: "s" });
    expect(b2).toEqual({ account_id: "acc_9", expires_on: "2027-01-01T00:00:00.000Z", redirect_uri: "https://app/cb", state: "s" });
  });

  it("deletes an account with DELETE /accounts/{id} and does not retry it", async () => {
    const f = vi.fn(async () => json(502, { type: "provider/server_error" }));
    await expect(make(f).deleteAccount("acc_9")).rejects.toBeInstanceOf(UnipileError);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.unipile.com/v2/accounts/acc_9");
    expect(init.method).toBe("DELETE");
  });

  it("retries reads on transient errors", async () => {
    let n = 0;
    const f = vi.fn(async () => (++n < 3 ? json(502, { type: "provider/server_error" }) : json(200, { id: "acc_1", status: "running", provider: "linkedin" })));
    await expect(make(f).getAccount("acc_1")).resolves.toMatchObject({ id: "acc_1" });
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("never retries writes and flags 5xx as unknown outcome", async () => {
    const f = vi.fn(async () => json(502, { type: "provider/server_error", title: "bad" }));
    const err = await make(f).sendMessage("acc", "chat", "x").catch((e) => e);
    expect(f).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(UnipileError);
    expect(err.outcome).toBe("unknown");
  });

  it("classifies network failures on writes as unknown and 4xx as not_sent", async () => {
    const e1 = await make(async () => { throw new TypeError("socket hang up"); }).sendMessage("a", "c", "x").catch((e) => e);
    expect(e1.outcome).toBe("unknown");
    const e2 = await make(async () => json(422, { type: "provider/unprocessable_entity", detail: "cannot_resend_yet" })).sendInvitation("a", { userId: "u" }).catch((e) => e);
    expect(e2.outcome).toBe("not_sent");
    expect(e2.isProviderThrottle).toBe(true);
    const e3 = await make(async () => json(401, { type: "provider/invalid_authorization" })).sendMessage("a", "c", "x").catch((e) => e);
    expect(e3.isAuthError).toBe(true);
    const e4 = await make(async () => json(429, { type: "api/too_many_requests" }, { "retry-after": "30" })).sendMessage("a", "c", "x").catch((e) => e);
    expect(e4.outcome).toBe("not_sent");
    expect(e4.retryAfterSeconds).toBe(30);
  });
});

describe("webhook signatures", () => {
  const body = JSON.stringify({ id: "evt_1", type: "message.new" });
  it("accepts a valid signature", () => {
    const header = signPayload("secret", body, 1000);
    expect(verifyUnipileSignature({ header, rawBody: body, secret: "secret", nowSeconds: 1010 })).toEqual({ ok: true });
  });
  it("rejects tampering, wrong secret, staleness and garbage", () => {
    const header = signPayload("secret", body, 1000);
    expect(verifyUnipileSignature({ header, rawBody: body + " ", secret: "secret", nowSeconds: 1000 }).ok).toBe(false);
    expect(verifyUnipileSignature({ header, rawBody: body, secret: "other", nowSeconds: 1000 }).ok).toBe(false);
    expect(verifyUnipileSignature({ header, rawBody: body, secret: "secret", nowSeconds: 2000 })).toEqual({ ok: false, reason: "stale" });
    expect(verifyUnipileSignature({ header: "nonsense", rawBody: body, secret: "secret" })).toEqual({ ok: false, reason: "malformed" });
    expect(verifyUnipileSignature({ header: null, rawBody: body, secret: "secret" })).toEqual({ ok: false, reason: "missing" });
  });
});
