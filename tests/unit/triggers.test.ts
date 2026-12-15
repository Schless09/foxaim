import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { decideAccept, decideReply, decideTimeout, DEFAULT_TRIGGERS, describeTriggers, orderByTrack, stepsForTrack, triggersOf, waitsForConnection, withdrawDays } from "@/lib/campaigns/triggers";
import { isAppendOnly, validateCampaign, type StepInput } from "@/lib/campaigns/sequence";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { applyAccept, applyReply, applyInviteTimeouts, queueInviteWithdrawals } = await import("@/lib/campaigns/transitions");

describe("trigger decisions", () => {
  it("acceptance resumes by default and branches when configured", () => {
    expect(decideAccept({ rule: "continue", track: "main", status: "waiting_connection", acceptedSteps: 0 })).toBe("resume");
    expect(decideAccept({ rule: "branch", track: "main", status: "in_progress", acceptedSteps: 1 })).toBe("branch");
    // a late acceptance after the "not accepted" path still starts the accept steps
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "completed", acceptedSteps: 1 })).toBe("branch");
    // ...and when the "not accepted" email step was paused for want of an address or mailbox
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "paused", acceptedSteps: 1, lastError: "Waiting for an email address" })).toBe("branch");
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "paused", acceptedSteps: 1, lastError: "No email account selected for this campaign" })).toBe("branch");
    // but not other pauses, or an email hold on the main path
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "paused", acceptedSteps: 1, lastError: "Sender removed from campaign" })).toBe("none");
    expect(decideAccept({ rule: "branch", track: "main", status: "paused", acceptedSteps: 1, lastError: "Waiting for an email address" })).toBe("none");
    // never after a reply or once stopped
    expect(decideAccept({ rule: "branch", track: "linkedin_reply", status: "in_progress", acceptedSteps: 1 })).toBe("none");
    expect(decideAccept({ rule: "branch", track: "main", status: "replied", acceptedSteps: 1 })).toBe("none");
  });

  it("replies follow the channel rule, and a second reply during follow-ups stops", () => {
    expect(decideReply({ rule: "stop", track: "main", status: "in_progress", followUpSteps: 0 })).toBe("stop");
    expect(decideReply({ rule: "continue", track: "main", status: "in_progress", followUpSteps: 0 })).toBe("record");
    expect(decideReply({ rule: "branch", track: "main", status: "completed", followUpSteps: 2 })).toBe("branch");
    expect(decideReply({ rule: "branch", track: "accepted", status: "in_progress", followUpSteps: 2 })).toBe("branch");
    expect(decideReply({ rule: "branch", track: "email_reply", status: "in_progress", followUpSteps: 2 })).toBe("stop");
    expect(decideReply({ rule: "branch", track: "main", status: "in_progress", followUpSteps: 0 })).toBe("stop");
  });

  it("invitation timeouts end the sequence or branch", () => {
    expect(decideTimeout({ rule: "stop", track: "main", status: "waiting_connection", notAcceptedSteps: 0 })).toBe("stop");
    expect(decideTimeout({ rule: "branch", track: "main", status: "in_progress", notAcceptedSteps: 1 })).toBe("branch");
    expect(decideTimeout({ rule: "branch", track: "accepted", status: "in_progress", notAcceptedSteps: 1 })).toBe("none");
    // a main sequence that ended with the invitation is "completed": it still starts the "not accepted" steps...
    expect(decideTimeout({ rule: "branch", track: "main", status: "completed", notAcceptedSteps: 1 })).toBe("branch");
    // ...but is left alone when the timeout just ends the sequence, or after a reply
    expect(decideTimeout({ rule: "stop", track: "main", status: "completed", notAcceptedSteps: 0 })).toBe("none");
    expect(decideTimeout({ rule: "branch", track: "main", status: "replied", notAcceptedSteps: 1 })).toBe("none");
  });

  it("emails wait for acceptance only on the main track in continue mode", () => {
    expect(waitsForConnection("email", "main", { on_accept: "continue" })).toBe(true);
    expect(waitsForConnection("email", "main", { on_accept: "branch" })).toBe(false);
    expect(waitsForConnection("email", "not_accepted", { on_accept: "continue" })).toBe(false);
    expect(waitsForConnection("message", "not_accepted", { on_accept: "branch" })).toBe(true);
  });

  it("orders steps by track and position", () => {
    const steps = [{ track: "accepted", position: 3 }, { track: "main", position: 1 }, { track: "accepted", position: 2 }, { track: "main", position: 0 }];
    expect(stepsForTrack(steps, "accepted").map((s) => s.position)).toEqual([2, 3]);
    expect(orderByTrack(steps).map((s) => s.track)).toEqual(["main", "main", "accepted", "accepted"]);
  });
});

describe("validation with triggers", () => {
  const invite: StepInput = { action: "connection_request", delay_minutes: 0, body: "", track: "main" };
  const email: StepInput = { action: "email", delay_minutes: 0, body: "Hi", subject: "Hello", track: "accepted" };

  it("accepts 'invite, then email when they accept'", () => {
    const issues = validateCampaign([invite, email], { ...DEFAULT_TRIGGERS, on_accept: "branch" }, { hasEmailAccount: true });
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });

  it("requires steps and an invitation for branching triggers", () => {
    const issues = validateCampaign([{ action: "profile_visit", delay_minutes: 0, body: "", track: "main" }], { ...DEFAULT_TRIGGERS, on_accept: "branch", on_email_reply: "branch" });
    expect(issues.filter((i) => i.level === "error").map((i) => i.track)).toEqual(["accepted", "accepted", "email_reply"]);
  });

  it("flags main-track messages that can never run once acceptance branches", () => {
    const issues = validateCampaign([invite, { action: "message", delay_minutes: 0, body: "Hi", track: "main" }, email], { ...DEFAULT_TRIGGERS, on_accept: "branch" }, { hasEmailAccount: true });
    expect(issues.some((i) => i.track === "main" && /never runs/.test(i.message))).toBe(true);
  });

  it("refuses an invitation where one is already known to exist", () => {
    const issues = validateCampaign([invite, { ...invite, track: "not_accepted" }], { ...DEFAULT_TRIGGERS, on_not_accepted: "branch" });
    expect(issues.some((i) => i.level === "error" && i.track === "not_accepted")).toBe(true);
  });
});

describe("transitions", () => {
  const AT = "2026-12-02T10:00:00.000Z";
  const campaign = (over: Record<string, unknown> = {}) => ({ id: "c1", workspace_id: "w1", name: "C", status: "active", ...DEFAULT_TRIGGERS, ...over });
  const cp = (over: Record<string, unknown> = {}) => ({ id: "cp1", campaign_id: "c1", prospect_id: "p1", status: "in_progress", track: "main", current_step: 1, replied_at: null, connection_status: "connected", ...over });
  const steps = [
    { id: "s0", campaign_id: "c1", track: "main", position: 0, action: "connection_request", delay_minutes: 0 },
    { id: "s1", campaign_id: "c1", track: "main", position: 1, action: "profile_visit", delay_minutes: 1440 },
    { id: "a0", campaign_id: "c1", track: "accepted", position: 2, action: "email", delay_minutes: 30 },
    { id: "r0", campaign_id: "c1", track: "linkedin_reply", position: 3, action: "email", delay_minutes: 60 },
    { id: "n0", campaign_id: "c1", track: "not_accepted", position: 4, action: "email", delay_minutes: 0 },
  ];
  const job = { id: "j1", campaign_prospect_id: "cp1", status: "scheduled" };

  beforeEach(() => {
    db = createFakeDb({ campaigns: [campaign()], campaign_steps: steps, campaign_prospects: [cp()], sending_jobs: [{ ...job }] });
  });

  it("acceptance starts the 'accepted' steps and cancels the main sequence's pending job", async () => {
    db.tables.campaigns[0].on_accept = "branch";
    expect(await applyAccept("cp1", AT)).toBe("branched");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "accepted", current_step: 0, status: "in_progress", next_action_at: "2026-12-02T10:30:00.000Z" });
    expect(db.tables.sending_jobs[0].status).toBe("cancelled");
  });

  it("acceptance in continue mode resumes a prospect waiting for the connection", async () => {
    db.tables.campaign_prospects[0].status = "waiting_connection";
    expect(await applyAccept("cp1", AT)).toBe("resumed");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "main", status: "in_progress", next_action_at: "2026-12-03T10:00:00.000Z" });
  });

  it("a LinkedIn reply runs the follow-ups when configured, then a second reply stops", async () => {
    db.tables.campaigns[0].on_linkedin_reply = "branch";
    expect(await applyReply("cp1", "linkedin", AT)).toBe("branched");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "linkedin_reply", replied_via: "linkedin", replied_at: AT });
    expect(await applyReply("cp1", "email", AT)).toBe("stopped");
    expect(db.tables.campaign_prospects[0].status).toBe("replied");
  });

  it("'keep going' only records the reply", async () => {
    db.tables.campaigns[0].on_email_reply = "continue";
    expect(await applyReply("cp1", "email", AT)).toBe("recorded");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", track: "main", replied_via: "email" });
    expect(db.tables.sending_jobs[0].status).toBe("scheduled");
  });

  it("invitation timeouts branch to the 'not accepted' steps", async () => {
    db.tables.campaigns[0].on_not_accepted = "branch";
    Object.assign(db.tables.campaign_prospects[0], { connection_status: "pending", status: "waiting_connection", invited_at: "2026-10-01T00:00:00.000Z" });
    expect(await applyInviteTimeouts(campaign({ on_not_accepted: "branch" }) as never, new Date(AT))).toBe(1);
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "not_accepted", status: "in_progress", current_step: 0 });
  });

  it("a completed main sequence (just the invitation) still branches on timeout", async () => {
    db.tables.campaigns[0].on_not_accepted = "branch";
    Object.assign(db.tables.campaign_prospects[0], { connection_status: "pending", status: "completed", invited_at: "2026-10-01T00:00:00.000Z" });
    expect(await applyInviteTimeouts(campaign({ on_not_accepted: "branch" }) as never, new Date(AT))).toBe(1);
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "not_accepted", status: "in_progress", current_step: 0, completed_at: null });
  });

  it("invitation timeouts end the sequence by default", async () => {
    Object.assign(db.tables.campaign_prospects[0], { connection_status: "pending", status: "waiting_connection", invited_at: "2026-10-01T00:00:00.000Z" });
    await applyInviteTimeouts(campaign() as never, new Date(AT));
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "completed", last_error: "Invitation not accepted" });
  });

  it("queues one withdrawal per timed-out invitation, through the sending queue", async () => {
    Object.assign(db.tables.campaign_prospects[0], { workspace_id: "w1", assigned_account_id: "acc1", connection_status: "pending", status: "waiting_connection", invited_at: "2026-11-20T00:00:00.000Z", invite_withdrawn_at: null });
    db.tables.sending_jobs.push({ id: "inv", campaign_prospect_id: "cp1", action: "connection_request", status: "succeeded", target_provider_id: "ACo1", completed_at: "2026-11-20T00:00:00.000Z" });
    await applyInviteTimeouts(campaign() as never, new Date(AT));
    expect(await queueInviteWithdrawals(campaign() as never, new Date(AT))).toBe(1);
    const w = db.tables.sending_jobs.filter((j) => j.action === "withdraw_invite");
    expect(w).toEqual([expect.objectContaining({ account_id: "acc1", campaign_prospect_id: "cp1", target_provider_id: "ACo1", idempotency_key: "cp:cp1:withdraw_invite" })]);
    expect(db.tables.campaign_prospects[0].invite_withdrawn_at).toBe(AT);
    // once only
    expect(await queueInviteWithdrawals(campaign() as never, new Date(AT))).toBe(0);
  });

  it("waits for the timeout, and respects campaigns that keep invitations", async () => {
    Object.assign(db.tables.campaign_prospects[0], { assigned_account_id: "acc1", connection_status: "pending", invited_at: "2026-11-28T00:00:00.000Z", invite_withdrawn_at: null });
    expect(await queueInviteWithdrawals(campaign() as never, new Date(AT))).toBe(0);
    db.tables.campaign_prospects[0].invited_at = "2026-11-01T00:00:00.000Z";
    expect(await queueInviteWithdrawals(campaign({ withdraw_on_timeout: false }) as never, new Date(AT))).toBe(0);
  });

  it("withdraws on its own day when withdraw_after_days is set", async () => {
    // invited 5 days before AT: past a 3 day timeout, but not the 10 day withdrawal
    Object.assign(db.tables.campaign_prospects[0], { workspace_id: "w1", assigned_account_id: "acc1", connection_status: "pending", status: "completed", invited_at: "2026-11-27T10:00:00.000Z", invite_withdrawn_at: null });
    const c = campaign({ on_not_accepted: "branch", invite_timeout_days: 3, withdraw_after_days: 10 });
    expect(await queueInviteWithdrawals(c as never, new Date(AT))).toBe(0);
    db.tables.campaign_prospects[0].invited_at = "2026-11-20T10:00:00.000Z";
    expect(await queueInviteWithdrawals(c as never, new Date(AT))).toBe(1);
  });

  it("a queued withdrawal survives the steps changing", async () => {
    db.tables.sending_jobs.push({ id: "w1", campaign_prospect_id: "cp1", action: "withdraw_invite", status: "scheduled" });
    db.tables.campaigns[0].on_accept = "branch";
    await applyAccept("cp1", AT);
    expect(db.tables.sending_jobs.find((j) => j.id === "w1")?.status).toBe("scheduled");
  });
});

describe("withdrawing invitations on timeout", () => {
  it("is on by default with a 10 day timeout", () => {
    expect(DEFAULT_TRIGGERS.withdraw_on_timeout).toBe(true);
    expect(DEFAULT_TRIGGERS.invite_timeout_days).toBe(10);
    expect(triggersOf({}).withdraw_on_timeout).toBe(true);
  });
  it("keeps a campaign's own choice", () => {
    expect(triggersOf({ withdraw_on_timeout: false, invite_timeout_days: 30 })).toMatchObject({ withdraw_on_timeout: false, invite_timeout_days: 30 });
  });
  it("withdraws on the timeout day unless withdraw_after_days says otherwise", () => {
    expect(withdrawDays(DEFAULT_TRIGGERS)).toBe(10);
    expect(withdrawDays({ invite_timeout_days: 3, withdraw_after_days: 10 })).toBe(10);
    expect(triggersOf({ invite_timeout_days: 3, withdraw_after_days: null }).withdraw_after_days).toBeNull();
    expect(describeTriggers({ ...DEFAULT_TRIGGERS, on_not_accepted: "branch", invite_timeout_days: 3, withdraw_after_days: 10 })).toEqual(
      expect.arrayContaining(["Not accepted in 3 days: run the “If not accepted” steps", "Invitation withdrawn after 10 days if still pending"]),
    );
  });
  it("says so in the summary", () => {
    expect(describeTriggers(DEFAULT_TRIGGERS)).toContain("Not accepted in 10 days: withdraw the invitation and end");
    expect(describeTriggers({ ...DEFAULT_TRIGGERS, withdraw_on_timeout: false })).toContain("Not accepted in 10 days: end");
  });
});

describe("editing a live track", () => {
  const saved = [{ id: "a", action: "connection_request" }, { id: "b", action: "handoff" }];
  it("allows adding steps at the end", () => {
    expect(isAppendOnly(saved, [...saved, { action: "message" }])).toBe(true);
    expect(isAppendOnly(saved, [...saved, { action: "message" }, { action: "email" }])).toBe(true);
    expect(isAppendOnly(saved, saved)).toBe(true);
  });
  it("refuses inserting, removing, reordering or swapping steps", () => {
    expect(isAppendOnly(saved, [saved[0], { action: "message" }, saved[1]])).toBe(false);
    expect(isAppendOnly(saved, [saved[0]])).toBe(false);
    expect(isAppendOnly(saved, [saved[1], saved[0]])).toBe(false);
    expect(isAppendOnly(saved, [saved[0], { id: "b", action: "message" }])).toBe(false);
    expect(isAppendOnly(saved, [...saved, { id: "x", action: "message" }])).toBe(false);
  });
});
