import { describe, expect, it } from "vitest";
import { isWithinWindow, localParts } from "@/lib/engine/window";
import { renderStep, CONNECTION_NOTE_MAX } from "@/lib/engine/render";
import { validateSequence } from "@/lib/campaigns/sequence";
import { minimizePayload } from "@/lib/sync/webhooks";
import { classifyOutcome } from "@/lib/unipile/errors";
import { CONNECTION_SYNC_RETRY_DELAYS_MINUTES, connectionSyncRetryDelay } from "@/lib/engine/connection-retry";

const campaign = { missing_variable_policy: "skip" as const, variable_fallbacks: {} };
const vars = { first_name: "Ana", last_name: "Lee", company: "Acme", job_title: "CTO", linkedin_url: "x", custom: {} };

describe("working windows", () => {
  const w = { timezone: "Europe/Paris", working_days: [1, 2, 3, 4, 5], window_start: "09:00", window_end: "17:30" };
  it("evaluates in the configured timezone", () => {
    // Wed 2026-12-02 08:30 UTC = 09:30 Paris
    expect(isWithinWindow(new Date("2026-12-02T08:30:00Z"), w)).toBe(true);
    // 07:30 UTC = 08:30 Paris
    expect(isWithinWindow(new Date("2026-12-02T07:30:00Z"), w)).toBe(false);
    // Saturday
    expect(isWithinWindow(new Date("2026-12-05T10:00:00Z"), w)).toBe(false);
  });
  it("reports local date parts", () => {
    expect(localParts(new Date("2026-12-02T23:30:00Z"), "Asia/Tokyo").date).toBe("2026-12-03");
  });
});

describe("step rendering", () => {
  it("is deterministic per prospect + step (retries reuse the same text)", () => {
    const step = { id: "s1", action: "message" as const, body: "{SPIN}a|b|c|d|e|f{ENDSPIN} {{first_name}}", subject: null };
    const a = renderStep({ step, campaign, campaignProspectId: "cp1", vars });
    const b = renderStep({ step, campaign, campaignProspectId: "cp1", vars });
    expect(a).toEqual(b);
  });
  it("skips prospects with missing variables instead of sending", () => {
    const r = renderStep({ step: { id: "s", action: "message", body: "Hi {{first_name}}", subject: null }, campaign, campaignProspectId: "cp", vars: { ...vars, first_name: "" } });
    expect(r).toEqual({ ok: false, error: "Missing variables: first_name" });
  });
  it("allows connection requests without a note and enforces the note limit", () => {
    expect(renderStep({ step: { id: "s", action: "connection_request", body: "", subject: null }, campaign, campaignProspectId: "cp", vars })).toEqual({ ok: true, message: null, subject: null });
    const long = renderStep({ step: { id: "s", action: "connection_request", body: "x".repeat(CONNECTION_NOTE_MAX + 1), subject: null }, campaign, campaignProspectId: "cp", vars });
    expect(long.ok).toBe(false);
  });
});

describe("sequence validation", () => {
  it("requires steps and a single connection request", () => {
    expect(validateSequence([]).some((i) => i.level === "error")).toBe(true);
    const two = validateSequence([
      { action: "connection_request", delay_minutes: 0, body: "" },
      { action: "connection_request", delay_minutes: 0, body: "" },
    ]);
    expect(two.some((i) => i.message.includes("Only one connection request"))).toBe(true);
  });
  it("warns when messaging without a prior invitation", () => {
    const r = validateSequence([{ action: "message", delay_minutes: 0, body: "hi" }]);
    expect(r).toEqual([expect.objectContaining({ level: "warning", step: 1 })]);
  });
  it("rejects malformed spintax", () => {
    expect(validateSequence([{ action: "message", delay_minutes: 0, body: "{SPIN}a|b" }]).some((i) => i.level === "error")).toBe(true);
  });
});

describe("webhook payload minimization", () => {
  it("keeps only the fields we use", () => {
    const m = minimizePayload("message.new", { id: "m1", chat_id: "c1", text: "hi", timestamp: "t", is_sender: false, sender: { id: "u1", display_name: "Ana", email: "secret@x.com", phone: "123" }, attachments: [{ big: true }] });
    expect(m).toMatchObject({ id: "m1", chat_id: "c1", text: "hi", sender: { id: "u1", display_name: "Ana" } });
    expect(JSON.stringify(m)).not.toContain("secret@x.com");
    expect(JSON.stringify(m)).not.toContain("attachments");
    expect(minimizePayload("unknown.event", { a: 1 })).toEqual({});
  });
});

describe("send outcome classification", () => {
  it("never treats ambiguous failures as safe to resend", () => {
    expect(classifyOutcome(0, "client/timeout")).toBe("unknown");
    expect(classifyOutcome(502, "provider/server_error")).toBe("unknown");
    expect(classifyOutcome(504, "api/proxy_timeout")).toBe("unknown");
    expect(classifyOutcome(429, "api/too_many_requests")).toBe("not_sent");
    expect(classifyOutcome(400, "api/invalid_parameters")).toBe("not_sent");
  });
});

describe("message step retries while LinkedIn catches up with an accepted invitation", () => {
  it("retries a known connection with growing delays, then gives up", () => {
    expect(connectionSyncRetryDelay({ attempt: 1, knownConnected: true })).toBe(CONNECTION_SYNC_RETRY_DELAYS_MINUTES[0]);
    expect(connectionSyncRetryDelay({ attempt: 2, knownConnected: true })).toBe(CONNECTION_SYNC_RETRY_DELAYS_MINUTES[1]);
    expect(connectionSyncRetryDelay({ attempt: CONNECTION_SYNC_RETRY_DELAYS_MINUTES.length + 1, knownConnected: true })).toBeNull();
  });
  it("never retries someone we have no evidence of being connected to", () => {
    expect(connectionSyncRetryDelay({ attempt: 1, knownConnected: false })).toBeNull();
  });
});
