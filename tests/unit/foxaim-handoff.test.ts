import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { FOXAIM_HANDOFF, handoffConfig, handoffDestination, handoffIssues, handoffSlackMessage } from "@/lib/handoffs/shared";
import { validateCampaign } from "@/lib/campaigns/sequence";
import { DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/slack", () => ({ postToUniboxChannelDetailed: async () => ({ ok: true }), slackConfigured: () => false, slackInteractive: () => false, updateSlackMessage: async () => {} }));
vi.mock("@/lib/env", () => ({ env: () => ({}), appUrl: (p: string) => p }));
const { sendHandoff } = await import("@/lib/handoffs");

const TARGET = "7d1c9a0e-3f42-4b8e-9a51-2c6f0b7e4d13";
const SRC_WS = "ws-recruitcha";
const DST_WS = "ws-healthleap";

describe("hand-off step settings", () => {
  it("reads a FoxAim target", () => {
    expect(handoffConfig({ body: ` ${TARGET} `, subject: "foxaim" })).toEqual({ provider: "foxaim", targetCampaignId: TARGET, keyEnv: FOXAIM_HANDOFF });
    expect(handoffConfig({ body: TARGET, subject: "HEALTHLEAP_AIMFOX_API_KEY" }).provider).toBe("aimfox");
  });
  it("requires a campaign for a FoxAim target, and no key", () => {
    expect(handoffIssues({ body: TARGET, subject: FOXAIM_HANDOFF })).toEqual([]);
    expect(handoffIssues({ body: "", subject: FOXAIM_HANDOFF })[0]).toMatch(/Choose the FoxAim campaign/);
    expect(handoffIssues({ body: "nope", subject: FOXAIM_HANDOFF })[0]).toMatch(/looks wrong/);
  });
  it("validates the SDR flow: SDR invite, accept goes to review then the hiring manager's FoxAim campaign, no accept goes to Instantly", () => {
    const issues = validateCampaign(
      [
        { action: "connection_request", delay_minutes: 0, body: "Hey {{first_name}}", track: "main" },
        { action: "handoff", delay_minutes: 30, body: TARGET, subject: FOXAIM_HANDOFF, track: "accepted" },
        { action: "instantly", delay_minutes: 0, body: "5cb191ff-0875-4a3f-95e8-464e9a19c6fc", subject: "INSTANTLY_HEALTHLEAP_API_KEY", track: "not_accepted" },
      ],
      { ...DEFAULT_TRIGGERS, on_accept: "branch", on_not_accepted: "branch", invite_timeout_days: 3 },
    );
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });
  it("names the destination in Slack", () => {
    const m = handoffSlackMessage({ prospectName: "Jane Doe", profileUrl: "u", senderName: "Dev Shah", campaignName: "HealthLeap_Data Engineer", waitedMinutes: 30, reviewUrl: "/handoffs", handoffId: "h1", destination: handoffDestination("foxaim", "Tamir · Data Engineers") });
    expect(m.text).toContain("Approve the hand-off to the FoxAim campaign “Tamir · Data Engineers”?");
    expect(JSON.stringify(m.blocks)).toContain("Approve the hand-off?");
  });
});

function seed(over: { targetStatus?: string; targetWs?: string; targetCompany?: string; existingInTarget?: boolean; dnc?: boolean; manual?: { note?: string; sourceStatus?: string } } = {}) {
  db = createFakeDb({
    workspaces: [
      { id: SRC_WS, company_id: "co1" },
      { id: DST_WS, company_id: over.targetCompany ?? "co1" },
    ],
    campaigns: [{ id: TARGET, name: "Tamir · Data Engineers", status: over.targetStatus ?? "active", workspace_id: over.targetWs ?? DST_WS, deleted_at: null }],
    prospects: [
      { id: "p1", workspace_id: SRC_WS, first_name: "Jane", last_name: "Doe", company: "Acme", job_title: "Data Engineer", email: "jane@acme.com", linkedin_url: "https://www.linkedin.com/in/jane", linkedin_url_normalized: "linkedin.com/in/jane", public_identifier: "jane", do_not_contact: over.dnc ?? false, deleted_at: null },
      ...(over.existingInTarget ? [{ id: "p-dst", workspace_id: DST_WS, linkedin_url_normalized: "linkedin.com/in/jane", deleted_at: null }] : []),
    ],
    prospect_custom_fields: [{ prospect_id: "p1", workspace_id: SRC_WS, key: "personalization_line", value: "Loved your dbt talk." }],
    linkedin_accounts: [{ id: "acc-sdr", workspace_id: SRC_WS, display_name: "Dev Shah" }],
    campaign_prospects: [
      ...(over.existingInTarget ? [{ id: "cp-dst", workspace_id: DST_WS, campaign_id: TARGET, prospect_id: "p-dst", status: "in_progress", handoff_id: null }] : []),
      ...(over.manual ? [{ id: "cp1", workspace_id: SRC_WS, campaign_id: "c-src", prospect_id: "p1", status: over.manual.sourceStatus ?? "in_progress", next_action_at: "2026-12-09T10:00:00Z" }] : []),
    ],
    sending_jobs: over.manual ? [{ id: "j1", campaign_prospect_id: "cp1", action: "message", status: "scheduled" }, { id: "j2", campaign_prospect_id: "cp1", action: "manual_message", status: "scheduled" }] : [],
    instantly_pushes: [],
    handoffs: [{ id: "h1", workspace_id: SRC_WS, campaign_id: "c-src", campaign_prospect_id: "cp1", prospect_id: "p1", account_id: "acc-sdr", provider: "foxaim", target_campaign_id: TARGET, key_env: FOXAIM_HANDOFF, profile_url: "https://www.linkedin.com/in/jane", status: "pending", created_at: "", ...(over.manual ? { source: "manual", note: over.manual.note ?? null, requested_by: "u1" } : { source: "step" }) }],
  });
}
const handoff = () => db.tables.handoffs[0] as never;

describe("approving a hand-off to a FoxAim campaign", () => {
  beforeEach(() => seed());

  it("creates the lead in the target workspace with its fields and SDR, and enrolls them", async () => {
    expect(await sendHandoff(handoff(), "u1")).toEqual({ ok: true, note: "Added to “Tamir · Data Engineers”" });
    const created = db.tables.prospects.find((p) => p.workspace_id === DST_WS)!;
    expect(created).toMatchObject({ first_name: "Jane", email: "jane@acme.com", linkedin_url_normalized: "linkedin.com/in/jane", source: "handoff" });
    const fields = Object.fromEntries(db.tables.prospect_custom_fields.filter((f) => f.prospect_id === created.id).map((f) => [f.key, f.value]));
    expect(fields).toEqual({ personalization_line: "Loved your dbt talk.", sdr_name: "Dev Shah" });
    expect(db.tables.campaign_prospects).toEqual([expect.objectContaining({ workspace_id: DST_WS, campaign_id: TARGET, prospect_id: created.id, status: "unassigned", handoff_id: "h1" })]);
    expect(db.tables.handoffs[0]).toMatchObject({ status: "sent", decided_by: "u1", error: null });
  });

  it("doesn't enroll someone twice", async () => {
    seed({ existingInTarget: true });
    expect(await sendHandoff(handoff(), "u1")).toEqual({ ok: true, note: "Already in “Tamir · Data Engineers”" });
    expect(db.tables.campaign_prospects).toHaveLength(1);
    // Someone already in the target keeps their enrollment as it was.
    expect(db.tables.campaign_prospects[0].handoff_id).toBeNull();
  });

  it("never crosses into another company", async () => {
    seed({ targetCompany: "co2" });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: false, error: expect.stringMatching(/another company/) });
    expect(db.tables.campaign_prospects).toHaveLength(0);
    expect(db.tables.handoffs[0].status).toBe("failed");
  });

  it("refuses a closed target and a do-not-contact lead", async () => {
    seed({ targetStatus: "completed" });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: false, error: expect.stringMatching(/completed/) });
    seed({ dnc: true });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: false, error: expect.stringMatching(/do not contact/) });
  });

  it("says when the target is still a draft", async () => {
    seed({ targetStatus: "draft" });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: true, note: expect.stringMatching(/draft: they start when it launches/) });
  });
});

describe("approving a lead a teammate moved (manual hand-off)", () => {
  it("adds them with the redirect note and ends their old enrollment", async () => {
    seed({ manual: { note: "A different role may fit you better." } });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: true });
    const created = db.tables.prospects.find((p) => p.workspace_id === DST_WS)!;
    const fields = Object.fromEntries(db.tables.prospect_custom_fields.filter((f) => f.prospect_id === created.id).map((f) => [f.key, f.value]));
    expect(fields.redirect_note).toBe("A different role may fit you better.");
    const source = db.tables.campaign_prospects.find((c) => c.id === "cp1")!;
    expect(source).toMatchObject({ status: "handed_off", next_action_at: null });
    expect(db.tables.sending_jobs.find((j) => j.id === "j1")).toMatchObject({ status: "cancelled", last_error: "moved" });
    expect(db.tables.sending_jobs.find((j) => j.id === "j2")!.status).toBe("scheduled");
  });

  it("leaves a finished enrollment as it was", async () => {
    seed({ manual: { sourceStatus: "replied" } });
    expect(await sendHandoff(handoff(), "u1")).toMatchObject({ ok: true });
    expect(db.tables.campaign_prospects.find((c) => c.id === "cp1")!.status).toBe("replied");
    expect(db.tables.sending_jobs.find((j) => j.id === "j1")!.status).toBe("scheduled");
  });

  it("says who moved them in Slack", () => {
    const m = handoffSlackMessage({ prospectName: "Jane Doe", profileUrl: "u", senderName: "Dev Shah", campaignName: "Procense_Full-stack SWE", waitedMinutes: 30, reviewUrl: "/handoffs", handoffId: "h1", destination: handoffDestination("foxaim", "HealthLeap SWE"), movedBy: "Andy", note: "Different role" });
    expect(m.text).toBe("Andy wants to move Jane Doe from Procense_Full-stack SWE to the FoxAim campaign “HealthLeap SWE”. Approve the hand-off?");
    const blocks = m.blocks as { type: string; text?: { text: string }; elements?: { text: string }[] }[];
    expect(blocks[0].text?.text).toContain("*Andy* wants to move *<u|Jane Doe>*");
    // The note sits in its own context line under the headline.
    expect(blocks.find((b) => b.type === "context")?.elements?.[0].text).toBe(":memo: “Different role”");
  });
});

describe("relationship owner", () => {
  it("routes only kept-warm plays on a hand-off step with an owner", async () => {
    const { routesToOwner } = await import("@/lib/handoffs/shared");
    const step = { action: "handoff", owner_campaign_id: TARGET };
    expect(["check_in", "referral_ask", "wait"].every((p) => routesToOwner(step, p as never))).toBe(true);
    expect(routesToOwner(step, "pitch")).toBe(false);
    expect(routesToOwner(step, "skip")).toBe(false);
    expect(routesToOwner({ action: "handoff", owner_campaign_id: null }, "check_in")).toBe(false);
    expect(routesToOwner({ action: "message", owner_campaign_id: TARGET }, "check_in")).toBe(false);
  });

  it("describes a manual move and a decision", async () => {
    const { handedOffLine } = await import("@/lib/handoffs/shared");
    expect(handedOffLine({ on: "2026-12-08T10:00:00Z", from: "HealthLeap", sdr: "Riya", manual: true, note: "Strong fit for Andy", decision: null })).toBe("Handed to you on 2026-12-08 from the campaign HealthLeap. A teammate moved them here: Strong fit for Andy");
    expect(handedOffLine({ on: "2026-12-08T10:00:00Z", from: null, sdr: "Riya", manual: false, decision: { play: "referral_ask", reason: "Not technical enough.", revisit_at: null } })).toBe(
      'Handed to you on 2026-12-08. They accepted Riya\'s invitation there and hadn\'t replied. RecruiterBrain\'s check there chose "Ask for referrals": Not technical enough.',
    );
  });
});
