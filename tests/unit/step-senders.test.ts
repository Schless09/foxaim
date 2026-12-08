import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { advanceFor, countStepsFor, describeSenderRule, nextStepIndex, normalizeSenderRule, sendersWithoutSteps, stepRunsFor } from "@/lib/campaigns/step-senders";
import { DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";
import { validateCampaign, type StepInput } from "@/lib/campaigns/sequence";
import { warmSteps } from "@/lib/campaigns/warm-split";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { applyAccept, applyInviteTimeouts } = await import("@/lib/campaigns/transitions");

const ANDY = "00000000-0000-4000-8000-00000000000a";
const DREW = "00000000-0000-4000-8000-00000000000d";
const SDR = "00000000-0000-4000-8000-000000000005";

// SDRs hand accepted leads off; Andy and Drew pitch their own.
const accepted = [
  { action: "handoff", delay_minutes: 30, sender_mode: "except" as const, sender_ids: [ANDY, DREW] },
  { action: "message", delay_minutes: 60, sender_mode: "only" as const, sender_ids: [ANDY, DREW] },
  { action: "message", delay_minutes: 4320, sender_mode: "only" as const, sender_ids: [ANDY, DREW] },
];

describe("step sender rules", () => {
  it("runs a step for every sender, only some, or all but some", () => {
    expect(stepRunsFor({}, SDR)).toBe(true);
    expect(stepRunsFor({ sender_mode: "only", sender_ids: [ANDY] }, ANDY)).toBe(true);
    expect(stepRunsFor({ sender_mode: "only", sender_ids: [ANDY] }, SDR)).toBe(false);
    expect(stepRunsFor({ sender_mode: "except", sender_ids: [ANDY] }, ANDY)).toBe(false);
    expect(stepRunsFor({ sender_mode: "except", sender_ids: [ANDY] }, SDR)).toBe(true);
    // a lead without a sender is nobody's
    expect(stepRunsFor({ sender_mode: "only", sender_ids: [ANDY] }, null)).toBe(false);
    expect(stepRunsFor({ sender_mode: "except", sender_ids: [ANDY] }, null)).toBe(true);
    // a mode without ids means every sender
    expect(stepRunsFor({ sender_mode: "only", sender_ids: [] }, SDR)).toBe(true);
  });

  it("finds the next step for a sender, skipping the others' steps", () => {
    expect(nextStepIndex(accepted, 0, SDR)).toBe(0);
    expect(nextStepIndex(accepted, 0, ANDY)).toBe(1);
    expect(nextStepIndex(accepted, 1, SDR)).toBe(-1);
    expect(advanceFor(accepted, 0, SDR)).toEqual({ index: 3, step: null });
    expect(advanceFor(accepted, 1, DREW)).toEqual({ index: 2, step: accepted[2] });
    expect(countStepsFor(accepted, SDR)).toBe(1);
    expect(countStepsFor(accepted, ANDY)).toBe(2);
  });

  it("normalises and describes rules", () => {
    expect(normalizeSenderRule({ sender_mode: "only", sender_ids: [ANDY, ANDY] })).toEqual({ sender_mode: "only", sender_ids: [ANDY] });
    expect(normalizeSenderRule({ sender_mode: "only", sender_ids: [] })).toEqual({ sender_mode: null, sender_ids: [] });
    expect(normalizeSenderRule({ sender_mode: null, sender_ids: [ANDY] })).toEqual({ sender_mode: null, sender_ids: [] });
    const name = (id: string) => (id === ANDY ? "Andy" : "Drew");
    expect(describeSenderRule(accepted[1], name)).toBe("Only for Andy, Drew");
    expect(describeSenderRule(accepted[0], name)).toBe("All senders except Andy, Drew");
    expect(describeSenderRule({}, name)).toBeNull();
  });

  it("lists senders who'd run none of a track's steps", () => {
    expect(sendersWithoutSteps(accepted, [ANDY, SDR])).toEqual([]);
    expect(sendersWithoutSteps(accepted.slice(1), [ANDY, SDR])).toEqual([SDR]);
    // nothing limited: nothing to report
    expect(sendersWithoutSteps([{}], [ANDY])).toEqual([]);
  });
});

describe("validation", () => {
  const invite: StepInput = { action: "connection_request", delay_minutes: 0, body: "", track: "main" };
  const trig = { ...DEFAULT_TRIGGERS, on_accept: "branch" as const };
  const handoff: StepInput = { action: "handoff", delay_minutes: 30, body: "11111111-1111-4111-8111-111111111111", subject: "FOXAIM", track: "accepted" };
  const pitch: StepInput = { action: "message", delay_minutes: 60, body: "Hi {{first_name}}", track: "accepted" };
  const names = { [ANDY]: "Andy", [DREW]: "Drew", [SDR]: "Sam" };

  it("accepts a hand-off for SDRs and a pitch for recruiters", () => {
    const steps = [invite, { ...handoff, sender_mode: "except" as const, sender_ids: [ANDY, DREW] }, { ...pitch, sender_mode: "only" as const, sender_ids: [ANDY, DREW] }];
    expect(validateCampaign(steps, trig, { senderNames: names }).filter((i) => i.level === "error" || /none of these steps/.test(i.message))).toEqual([]);
  });

  it("refuses limits on the main sequence and limits without senders", () => {
    const errors = (steps: StepInput[]) => validateCampaign(steps, trig).filter((i) => i.level === "error").map((i) => i.message);
    expect(errors([{ ...invite, sender_mode: "only", sender_ids: [ANDY] }, pitch]).some((m) => /trigger/.test(m))).toBe(true);
    expect(errors([invite, { ...pitch, sender_mode: "only", sender_ids: [] }]).some((m) => /at least one sender/.test(m))).toBe(true);
  });

  it("warns when some senders' leads would run none of a trigger's steps", () => {
    const issues = validateCampaign([invite, { ...pitch, sender_mode: "only", sender_ids: [ANDY] }], trig, { senderNames: names });
    expect(issues.find((i) => i.track === "accepted" && i.step === null)?.message).toMatch(/Drew, Sam/);
  });
});

describe("warm split", () => {
  it("leaves accepted steps limited to some senders out of the main sequence", () => {
    const source = [
      { action: "connection_request" as const, delay_minutes: 0, body: "", subject: null, template_id: null, track: "main" as const },
      { action: "message" as const, delay_minutes: 60, body: "Pitch", subject: null, template_id: null, track: "accepted" as const, sender_mode: "only" as const, sender_ids: [ANDY] },
      { action: "message" as const, delay_minutes: 60, body: "Everyone", subject: null, template_id: null, track: "accepted" as const },
    ];
    const main = warmSteps(source, { on_accept: "branch" }).filter((s) => s.track === "main");
    expect(main.map((s) => s.body)).toEqual(["Everyone"]);
  });
});

describe("transitions by sender", () => {
  const AT = "2026-12-02T10:00:00.000Z";
  const campaign = (over: Record<string, unknown> = {}) => ({ id: "c1", workspace_id: "w1", name: "C", status: "active", ...DEFAULT_TRIGGERS, on_accept: "branch", ...over });
  const cp = (sender: string, over: Record<string, unknown> = {}) => ({ id: "cp1", campaign_id: "c1", prospect_id: "p1", status: "completed", track: "main", current_step: 1, replied_at: null, connection_status: "connected", assigned_account_id: sender, ...over });
  const steps = [
    { id: "s0", campaign_id: "c1", track: "main", position: 0, action: "connection_request", delay_minutes: 0 },
    ...accepted.map((s, i) => ({ id: `a${i}`, campaign_id: "c1", track: "accepted", position: i + 1, ...s })),
    { id: "n0", campaign_id: "c1", track: "not_accepted", position: 4, action: "instantly", delay_minutes: 0, sender_mode: "except", sender_ids: [ANDY] },
  ];
  const seed = (sender: string, over: Record<string, unknown> = {}) => {
    db = createFakeDb({ campaigns: [campaign()], campaign_steps: steps, campaign_prospects: [cp(sender, over)], sending_jobs: [] });
  };

  beforeEach(() => seed(SDR));

  it("an SDR's lead starts on the hand-off", async () => {
    expect(await applyAccept("cp1", AT)).toBe("branched");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "accepted", current_step: 0, next_action_at: "2026-12-02T10:30:00.000Z" });
  });

  it("a recruiter's lead skips the hand-off and starts on the pitch, timed from the acceptance", async () => {
    seed(ANDY);
    expect(await applyAccept("cp1", AT)).toBe("branched");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "accepted", current_step: 1, next_action_at: "2026-12-02T11:00:00.000Z" });
  });

  it("with no steps for the lead's sender, the timeout doesn't branch", async () => {
    seed(ANDY, { connection_status: "pending", invited_at: "2026-10-01T00:00:00.000Z" });
    await applyInviteTimeouts(campaign({ on_not_accepted: "branch" }) as never, new Date(AT));
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "main", status: "completed" });
    seed(DREW, { connection_status: "pending", invited_at: "2026-10-01T00:00:00.000Z" });
    await applyInviteTimeouts(campaign({ on_not_accepted: "branch" }) as never, new Date(AT));
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "not_accepted", current_step: 0 });
  });
});
