import { describe, expect, it, vi } from "vitest";
import { UnipileHttpClient } from "@/lib/unipile/client";
import { MockUnipile } from "@/lib/unipile/mock";
import { emailHtmlFromText, renderStep } from "@/lib/engine/render";
import { validateSequence } from "@/lib/campaigns/sequence";
import { minimizePayload } from "@/lib/sync/webhooks";
import { escapeLike, firstAddress, isValidEmail, normalizeEmail } from "@/lib/email/address";
import { linkedInContactEmail } from "@/lib/engine/executor";
import { SUBSCRIBED_WEBHOOK_EVENTS } from "@/lib/unipile/types";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const make = (f: (url: string, init?: RequestInit) => Promise<Response>) => new UnipileHttpClient({ baseUrl: "https://api.unipile.com/v2", apiKey: "k", fetch: f, sleep: async () => {} });
const campaign = { missing_variable_policy: "skip" as const, variable_fallbacks: {} };
const vars = { first_name: "Ana", last_name: "Lee", company: "Acme", job_title: "CTO", linkedin_url: "x", custom: {} };

describe("Unipile email client", () => {
  it("posts the documented v2 send-email body", async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const f = vi.fn(async (..._a: [string, RequestInit?]) => json(200, { object: "EmailSent", id: "em_1", message_id: "<m1@x>" }));
    const r = await make(f).sendEmail("acc_1", { to: [{ email: "ana@acme.com", display_name: "Ana Lee" }], subject: "Hi", plainText: "Hello", html: "<p>Hello</p>" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.unipile.com/v2/acc_1/emails/send");
    expect(init!.method).toBe("POST");
    expect(JSON.parse(init!.body as string)).toEqual({ to: [{ email: "ana@acme.com", display_name: "Ana Lee" }], subject: "Hi", plain_text: "Hello", html: "<p>Hello</p>" });
    expect(r).toEqual({ id: "em_1", message_id: "<m1@x>" });
  });

  it("never retries a send (a 5xx is an unknown outcome)", async () => {
    const f = vi.fn(async () => json(503, { type: "api/service_unavailable" }));
    const e = await make(f).sendEmail("acc_1", { to: [{ email: "a@b.co" }], subject: "s", plainText: "t" }).catch((x) => x);
    expect(f).toHaveBeenCalledTimes(1);
    expect(e.outcome).toBe("unknown");
  });

  it("offers mailbox providers on hosted auth and keeps LinkedIn as the default", async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const f = vi.fn(async (..._a: [string, RequestInit?]) => json(201, { object: "HostedAuthUrl", link: "https://auth" }));
    const c = make(f);
    await c.createHostedAuthLink({ redirectUri: "https://app/cb", state: "s", expiresOn: new Date("2026-12-01T00:00:00Z"), providers: ["google", "outlook", "imap"] });
    await c.createHostedAuthLink({ redirectUri: "https://app/cb", state: "s", expiresOn: new Date("2026-12-01T00:00:00Z") });
    expect(JSON.parse(f.mock.calls[0][1]!.body as string).providers).toEqual(["google", "outlook", "imap"]);
    expect(JSON.parse(f.mock.calls[1][1]!.body as string).providers).toEqual(["linkedin"]);
  });

  it("reads the primary sender address", async () => {
    const f = vi.fn(async () => json(200, { data: [{ object: "EmailSender", email: "me@work.com", is_primary: true, verification_status: "verified" }] }));
    expect((await make(f).listEmailSenders("acc_1"))[0].email).toBe("me@work.com");
  });

  it("the webhook registration script subscribes to every event the app handles", async () => {
    const { readFileSync } = await import("node:fs");
    const script = readFileSync(new URL("../../scripts/register-unipile-webhook.mjs", import.meta.url), "utf8");
    for (const e of SUBSCRIBED_WEBHOOK_EVENTS) expect(script).toContain(`"${e}"`);
  });

  it("subscribes to email webhooks", () => {
    expect(SUBSCRIBED_WEBHOOK_EVENTS).toContain("email.new");
    expect(SUBSCRIBED_WEBHOOK_EVENTS).toContain("email.new.bounce");
  });

  it("mock keeps email accounts recognisable after a reload", async () => {
    const m = new MockUnipile();
    const { link } = await m.createHostedAuthLink({ redirectUri: "/api/accounts/callback", state: "s", expiresOn: new Date(), providers: ["google"] });
    const id = new URL(link).searchParams.get("account_id")!;
    expect((await new MockUnipile().getAccount(id)).provider).toBe("google");
  });
});

describe("email steps", () => {
  const step = { id: "s1", action: "email" as const, body: "Hi {{first_name}},\n\nGreat to connect.", subject: "{SPIN}Hello|Hi{ENDSPIN} {{first_name}}" };

  it("renders subject and body once, deterministically", () => {
    const a = renderStep({ step, campaign, campaignProspectId: "cp", vars });
    expect(a).toEqual(renderStep({ step, campaign, campaignProspectId: "cp", vars }));
    expect(a.ok && a.subject).toMatch(/^(Hello|Hi) Ana$/);
    expect(a.ok && a.message).toBe("Hi Ana,\n\nGreat to connect.");
  });

  it("skips when the subject can't be personalized", () => {
    const r = renderStep({ step: { ...step, subject: "For {{company}}" }, campaign, campaignProspectId: "cp", vars: { ...vars, company: "" } });
    expect(r).toEqual({ ok: false, error: "Missing variables in subject: company" });
  });

  it("validates subject, body and mailbox", () => {
    const issues = validateSequence([{ action: "connection_request", delay_minutes: 0, body: "" }, { action: "email", delay_minutes: 0, body: "", subject: "" }], { hasEmailAccount: false });
    const msgs = issues.filter((i) => i.level === "error").map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining(["Email subject is empty.", "Email body is empty.", "Choose an email account to send from (Senders step)."]));
  });

  it("accepts a valid email after an invitation without warnings", () => {
    const issues = validateSequence([{ action: "connection_request", delay_minutes: 0, body: "" }, { action: "email", delay_minutes: 0, body: "Hi", subject: "Hello" }], { hasEmailAccount: true });
    expect(issues).toEqual([]);
  });

  it("warns when there's no invitation to wait for", () => {
    const issues = validateSequence([{ action: "email", delay_minutes: 0, body: "Hi", subject: "Hello" }], { hasEmailAccount: true });
    expect(issues.map((i) => i.level)).toEqual(["warning"]);
  });

  it("turns plain text into escaped HTML paragraphs", () => {
    expect(emailHtmlFromText("Hi <b>Ana</b> & co,\nline 2\n\nBye")).toBe("<p>Hi &lt;b&gt;Ana&lt;/b&gt; &amp; co,<br>line 2</p>\n<p>Bye</p>");
  });
});

describe("email addresses", () => {
  it("normalizes and validates", () => {
    expect(normalizeEmail("  Ana.Lee@Acme.COM ")).toBe("ana.lee@acme.com");
    expect(normalizeEmail("not an email")).toBeNull();
    expect(isValidEmail("a@b")).toBe(false);
  });
  it("escapes LIKE wildcards (underscores are common in addresses)", () => {
    expect(escapeLike("first_last%@x.com")).toBe("first\\_last\\%@x.com");
  });
  it("reads attendee fields in either shape", () => {
    expect(firstAddress([{ email: "A@b.co" }])).toBe("a@b.co");
    expect(firstAddress({ email: "a@b.co" })).toBe("a@b.co");
    expect(firstAddress(null)).toBeNull();
  });
  it("finds a shared LinkedIn contact email defensively", () => {
    expect(linkedInContactEmail({ contact_info: { emails: ["Ana@Acme.com"] } })).toBe("ana@acme.com");
    expect(linkedInContactEmail({ contact_info: { emails: [{ email: "x@y.io" }] } })).toBe("x@y.io");
    expect(linkedInContactEmail({ contact_info: { email: "z@y.io" } })).toBe("z@y.io");
    expect(linkedInContactEmail({ id: "ACo" })).toBeNull();
  });
});

describe("email webhook minimization", () => {
  it("keeps addresses and metadata, never the body", () => {
    const m = minimizePayload("email.new", { folder_id: "f", email: { id: "e1", subject: "Re: hi", from: [{ email: "a@b.co", display_name: "A" }], to: [{ email: "me@x.co" }], body: "<html>secret</html>", body_plain: "secret", snippet: "Thanks!" } });
    expect(JSON.stringify(m)).not.toContain("secret");
    expect(m).toMatchObject({ email: { id: "e1", subject: "Re: hi", from: [{ email: "a@b.co" }], snippet: "Thanks!" } });
  });
  it("keeps the bounced email id", () => {
    expect(minimizePayload("email.new.bounce", { reason: "no such user", code: "550", email: { id: "e1", body: "x" } })).toEqual({ reason: "no such user", code: "550", type: undefined, date: undefined, email: { id: "e1" } });
  });
});
