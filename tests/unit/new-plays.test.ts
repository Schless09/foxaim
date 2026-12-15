import { describe, expect, it, vi } from "vitest";
import { createFakeDb } from "../stubs/fake-supabase";

const db = createFakeDb({});
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { toReplyBrainDecision, RECRUITER_BRAIN_PROMPT, RECRUITER_BRAIN_REPLY_PROMPT, writesMessage } = await import("@/lib/ai/recruiter-brain");
const { reengageWithoutHistory } = await import("@/lib/campaigns/drafts");
const { consistencyWarnings, normalizeAssessment } = await import("@/lib/campaigns/recruiter-brain-assessment");
const { PLAYS, MESSAGE_PLAYS, PLAY_LABEL, isMessagePlay } = await import("@/lib/intel/insights");
const { REPLY_PLAYS, NEXT_PLAYS, REPLY_PLAY_LABEL } = await import("@/lib/campaigns/recruiter-brain-plays");
const { routesToOwner } = await import("@/lib/handoffs/shared");

const base = { kind: "reply" as const, channel: "linkedin" as const };
const out = (o: Record<string, unknown> = {}) => ({ reply_play: "qualify", reason: "Sounds open, but what they'd want is unknown.", subject: null, body: "Thanks! What would you want your next role to look like?", needs_review: false, review_reason: null, next_play: "reengage", next_after_days: 120, next_reason: "Pick it back up in spring.", ...o });
const raw = { fit: "strong" as const, fit_evidence: ["Profile: staff backend engineer"], timing: "now" as const, timing_evidence: ["Conversation: open to a move"], confidence: "high" as const, unknowns: [], risks: [] };

describe("reengage and qualify", () => {
  it("are message plays everywhere they're allowed", () => {
    for (const p of ["reengage", "qualify"] as const) {
      expect(PLAYS).toContain(p);
      expect(MESSAGE_PLAYS).toContain(p);
      expect(isMessagePlay(p)).toBe(true);
      expect(PLAY_LABEL[p]).toBeTruthy();
      expect(REPLY_PLAY_LABEL[p]).toBeTruthy();
      expect(NEXT_PLAYS).toContain(p);
      expect(REPLY_PLAYS).toContain(p);
    }
  });

  it("the prompts define both", () => {
    for (const prompt of [RECRUITER_BRAIN_PROMPT, RECRUITER_BRAIN_REPLY_PROMPT]) {
      expect(prompt).toContain("- reengage:");
      expect(prompt).toContain("- qualify:");
    }
  });

  it("qualify answers a reply, and reengage can be the future action", () => {
    const d = toReplyBrainDecision(out() as never, { ...base, trigger: { kind: "reply" } }, "m")!;
    expect(d).toMatchObject({ play: "qualify", next: { play: "reengage", afterDays: 120 } });
  });

  it("reengage never answers a message they just sent", () => {
    expect(toReplyBrainDecision(out({ reply_play: "reengage" }) as never, { ...base, trigger: { kind: "reply" } }, "m")!.play).toBe("check_in");
    expect(toReplyBrainDecision(out({ reply_play: "reengage" }) as never, base, "m")!.play).toBe("check_in");
  });

  it("reengage fits a planned follow-up after a quiet stretch", () => {
    const trigger = { kind: "follow_up" as const, play: "reengage" as const, reason: null, plannedOn: "2026-08-01" };
    expect(toReplyBrainDecision(out({ reply_play: "reengage" }) as never, { ...base, trigger }, "m")!.play).toBe("reengage");
  });

  it("without the offer, qualify becomes a check in but reengage stays", () => {
    const trigger = { kind: "follow_up" as const, play: "reengage" as const, reason: null, plannedOn: "2026-08-01" };
    const d = toReplyBrainDecision(out({ reply_play: "qualify", next_play: "qualify" }) as never, { ...base, noOffer: true, trigger }, "m")!;
    expect(d.play).toBe("check_in");
    expect(d.next?.play).toBe("check_in");
    expect(toReplyBrainDecision(out({ reply_play: "reengage" }) as never, { ...base, noOffer: true, trigger }, "m")!.play).toBe("reengage");
  });

  it("a re-engage with no history becomes a flagged check in", () => {
    const d = reengageWithoutHistory({ play: "reengage", reason: "Spoke last year.", revisitAfterDays: null, model: "m", draft: { subject: null, body: "Hi, since we last spoke...", needsReview: false, reviewReason: null, model: "m" } });
    expect(d.play).toBe("check_in");
    expect(d.reason).toContain("haven't written to us");
    expect(d.draft).toMatchObject({ needsReview: true, body: "Hi, since we last spoke..." });
    expect(d.draft?.reviewReason).toMatch(/^Check: written as a re-engage/);
  });

  it("qualify with everything already clear is flagged; low confidence suggests it", () => {
    const a = normalizeAssessment(raw)!;
    expect(consistencyWarnings("qualify", a)).toEqual(["Asking first, though fit and timing are already clear"]);
    expect(consistencyWarnings("qualify", { ...a, confidence: "low" })).toEqual([]);
    expect(consistencyWarnings("pitch", { ...a, confidence: "low" })[0]).toContain("qualify asks first");
  });

  it("with a relationship owner, both go to the owner and aren't written here", () => {
    const step = { action: "handoff", owner_campaign_id: "own" };
    expect(routesToOwner(step, "reengage")).toBe(true);
    expect(routesToOwner(step, "qualify")).toBe(true);
    expect(writesMessage("qualify", { handoffTo: "Client", ownerTo: "Andy" })).toBe(false);
    expect(writesMessage("qualify", { handoffTo: "Client", ownerTo: null })).toBe(true);
  });
});

describe("a no with an offer of referrals", () => {
  it("is classified as a referral, and the prompts take the offer up", async () => {
    const { mockClassify } = await import("@/lib/ai/mock-classifier");
    expect(mockClassify("Hi Aman, I'm quite happy where I am right now, but I do know a handful of very talented engineers who might be interested", "2026-12-14").intent).toBe("referral");
    const { DRAFT_SYSTEM_PROMPT } = await import("@/lib/ai/drafter");
    expect(DRAFT_SYSTEM_PROMPT).toContain("Never ask whether they know anyone when they just said they do");
    expect(RECRUITER_BRAIN_REPLY_PROMPT).toContain("Not months.");
  });
});
