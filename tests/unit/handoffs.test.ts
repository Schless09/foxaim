import { describe, expect, it } from "vitest";
import { aimfoxTargetsBody, handoffConfig, handoffIssues, handoffSlackMessage, readAimfoxResponse } from "@/lib/handoffs/shared";
import { validateSequence, validateCampaign } from "@/lib/campaigns/sequence";
import { DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";

const ID = "5c9098ed-d7df-402f-85e0-f7a635c35c86";

describe("hand-off step settings", () => {
  it("reads the campaign id and key variable, defaulting the key name", () => {
    expect(handoffConfig({ body: ` ${ID} `, subject: "PROCENSE_AIMFOX_API_KEY" })).toEqual({ targetCampaignId: ID, keyEnv: "PROCENSE_AIMFOX_API_KEY" });
    expect(handoffConfig({ body: ID, subject: null }).keyEnv).toBe("AIMFOX_API_KEY");
  });
  it("only accepts key variables ending in AIMFOX_API_KEY", () => {
    expect(handoffIssues({ body: ID, subject: "PROCENSE_AIMFOX_API_KEY" })).toEqual([]);
    expect(handoffIssues({ body: ID, subject: "FOXAIM_SUPABASE_SERVICE_ROLE_KEY" })).toHaveLength(1);
    expect(handoffIssues({ body: ID, subject: "OPENAI_API_KEY" })).toHaveLength(1);
  });
  it("requires a plausible campaign id", () => {
    expect(handoffIssues({ body: "", subject: null })[0]).toMatch(/Enter the Aimfox campaign ID/);
    expect(handoffIssues({ body: "https://app.aimfox.com/x", subject: null })[0]).toMatch(/looks wrong/);
  });
});

describe("sequence validation", () => {
  it("accepts a hand-off on the accepted track and rejects a bad one", () => {
    const ok = validateSequence([{ action: "handoff", delay_minutes: 30, body: ID, subject: "PROCENSE_AIMFOX_API_KEY", track: "accepted" }], { track: "accepted" });
    expect(ok.filter((i) => i.level === "error")).toEqual([]);
    const bad = validateSequence([{ action: "handoff", delay_minutes: 30, body: "", subject: "X", track: "accepted" }], { track: "accepted" });
    expect(bad.filter((i) => i.level === "error").length).toBe(2);
  });
  it("validates a whole connect-then-hand-off campaign", () => {
    const issues = validateCampaign(
      [
        { action: "connection_request", delay_minutes: 0, body: "Hey {{first_name}}, {SPIN}a|b{ENDSPIN}", track: "main" },
        { action: "handoff", delay_minutes: 30, body: ID, subject: "PROCENSE_AIMFOX_API_KEY", track: "accepted" },
      ],
      { ...DEFAULT_TRIGGERS, on_accept: "branch", on_linkedin_reply: "stop" },
    );
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });
});

describe("Aimfox", () => {
  it("builds the add-targets body", () => {
    expect(aimfoxTargetsBody("https://www.linkedin.com/in/jane")).toEqual({ type: "profile_url", profiles: [{ profile_url: "https://www.linkedin.com/in/jane", custom_variables: {} }] });
  });
  it("reads responses", () => {
    expect(readAimfoxResponse(200, { status: "ok", profiles: [{ id: "1" }], failed: [] })).toMatchObject({ ok: true });
    expect(readAimfoxResponse(200, { status: "ok", profiles: [], failed: [] })).toEqual({ ok: true, note: "Already on the Aimfox campaign's list" });
    expect(readAimfoxResponse(200, { status: "ok", profiles: [], failed: [{ profile_url: "x" }] })).toMatchObject({ ok: false });
    expect(readAimfoxResponse(401, {})).toEqual({ ok: false, error: "Aimfox rejected the API key" });
    expect(readAimfoxResponse(404, {})).toEqual({ ok: false, error: "Aimfox campaign not found" });
    expect(readAimfoxResponse(500, { message: "boom" })).toEqual({ ok: false, error: "Aimfox error 500: boom" });
  });
});

describe("Slack message", () => {
  it("names the lead, the sender and links to the review page", () => {
    const m = handoffSlackMessage({ prospectName: "Jane <Doe>", profileUrl: "https://www.linkedin.com/in/jane", senderName: "Gargi Das", campaignName: "Procense", waitedMinutes: 31, reviewUrl: "https://app/handoffs", conversationUrl: "https://app/unibox?c=1" });
    expect(m.text).toContain("Gargi Das's invitation");
    expect(m.text).toContain("31 minutes");
    const json = JSON.stringify(m.blocks);
    expect(json).toContain("Jane &lt;Doe&gt;");
    expect(json).toContain("https://app/handoffs");
    expect(json).toContain("Open in Unibox");
  });
});
