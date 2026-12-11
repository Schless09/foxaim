import { describe, expect, it } from "vitest";
import { assessmentFromRow, assessmentSummary, assessmentToRow, consistencyWarnings, normalizeAssessment } from "@/lib/campaigns/recruiter-brain-assessment";
import { toReplyBrainDecision } from "@/lib/ai/recruiter-brain";

const raw = { fit: "strong" as const, fit_evidence: ["Profile: staff backend engineer, the role's stack"], timing: "now" as const, timing_evidence: ["Conversation: said they're open to a move"], confidence: "high" as const, unknowns: ["Pay expectations"], risks: [] };

describe("RecruiterBrain's assessment", () => {
  it("keeps evidence short and few", () => {
    const a = normalizeAssessment({ ...raw, fit_evidence: ["a", "b", "c", "d", "x".repeat(500)] })!;
    expect(a.fitEvidence).toEqual(["a", "b", "c"]);
    expect(normalizeAssessment({ ...raw, risks: ["  spaced   out  "] })!.risks).toEqual(["spaced out"]);
  });

  it("one unknown band caps confidence at medium", () => {
    expect(normalizeAssessment({ ...raw, timing_evidence: [] })).toMatchObject({ timing: "unknown", confidence: "medium" });
  });

  it("flags plays that don't follow from fit and timing", () => {
    const a = normalizeAssessment(raw)!;
    expect(consistencyWarnings("wait", a)).toEqual(["Holding off, but this is a strong fit with timing now"]);
    expect(consistencyWarnings("skip", a)).toEqual(["Skipping a strong fit"]);
    expect(consistencyWarnings("pitch", a)).toEqual([]);
    expect(consistencyWarnings("referral_ask", { ...a, confidence: "low" })).toEqual(["Low confidence: little is known about them (qualify asks first)"]);
    expect(consistencyWarnings("wait", a, true)).toEqual([]);
  });

  it("round-trips through the stored row and reads badly shaped rows as nothing", () => {
    const a = { ...normalizeAssessment(raw)!, warnings: ["w"] };
    expect(assessmentFromRow(assessmentToRow(a))).toEqual(a);
    expect(assessmentFromRow({ fit: "amazing" })).toBeNull();
    expect(assessmentFromRow(null)).toBeNull();
    expect(assessmentSummary(a)).toBe("Strong fit · Timing: now · high confidence");
  });

  it("on a reply, staying quiet with a strong fit and timing now is flagged", () => {
    const base = { kind: "reply" as const, channel: "linkedin" as const };
    const d = toReplyBrainDecision({ assessment: raw, reply_play: "none", reason: "x", subject: null, body: null, needs_review: false, review_reason: null, next_play: "none", next_after_days: null, next_reason: null }, base, "m")!;
    expect(d.assessment?.warnings).toEqual(["Holding off, but this is a strong fit with timing now"]);
  });
});
