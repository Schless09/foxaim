import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import {
  employerKey,
  nextAnniversary,
  parseDate,
  positionsFromUnipile,
  profileFacts,
  seniorityOf,
  snapshotFromHarvest,
  tenureBucket,
  type Position,
} from "@/lib/intel/positions";
import { MIN_SAMPLE, renderInsights, summarizeOutcomes, type OutcomeRow } from "@/lib/intel/insights";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "mock" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { renderProspectContext } = await import("@/lib/intel/context");
const { toBrainDecision, buildBrainInput, REVISIT_MAX_DAYS, RECRUITER_BRAIN_PROMPT } = await import("@/lib/ai/recruiter-brain");
const { DRAFT_MODEL, __setOpenAIClient } = await import("@/lib/ai/drafter");
const { saveProspectProfile } = await import("@/lib/intel/profiles");
const { anniversaryWakes, runSignals } = await import("@/lib/intel/signals");
const { limitResearch, getCompanyBrief, researchCompany, __setResearchGeminiClient } = await import("@/lib/intel/company");
const { mergeBrief, briefLine, raiseBucket, renderCompanyBrief, newsSince, normalizeCompanyName } = await import("@/lib/intel/company-brief");
const { refreshProfile, loadProfile } = await import("@/lib/intel/profiles");
const { __setHarvestFetch } = await import("@/lib/intel/harvest");
const { draftForStep, rerunRecruiterBrain, approve, HANDOFF_CHECK_GUIDANCE } = await import("@/lib/campaigns/drafts");

const TODAY = new Date("2026-12-09T12:00:00Z");

/** What the company web search returns in tests (Checksum-like: a small seed round years ago). */
let research: Record<string, unknown> = {};
const noResearch = { found: false, summary: null, is_public: null, acquired_by: null, funding_stage: null, total_funding_usd: null, last_round: null, employee_count: null, headcount_trend: null, news: [] };
/** The decide calls (not company research), in order. */
const decideCalls = (parse: ReturnType<typeof vi.fn>) => parse.mock.calls.map((c) => c[0] as { input: string; instructions: string; tools?: unknown }).filter((r) => !r.tools);

// Blair's profile, as HarvestAPI returns it.
const harvestBlair = {
  firstName: "Blair",
  headline: "Building at Mithril",
  location: { linkedinText: "Palo Alto, California, United States" },
  experience: [
    { position: "Member of Technical Staff", companyName: "Mithril", companyLink: "https://www.linkedin.com/company/mithril/", startDate: { month: "Oct", year: 2026, text: "Oct 2026" }, endDate: { text: "Present" }, location: "Palo Alto, California" },
    { position: "Software Engineer", companyName: "TollBit", startDate: { month: "May", year: 2025 }, endDate: { month: "Oct", year: 2026 } },
    { position: "Software Engineer", companyName: "Toast", startDate: { month: "Oct", year: 2021 }, endDate: { month: "May", year: 2025 }, description: "Built features, fixed bugs, and occasionally burned the toast." },
    { position: "Software Engineer", companyName: "Citi", startDate: { month: "Aug", year: 2020 }, endDate: { month: "Oct", year: 2021 } },
  ],
};

describe("profile parsing", () => {
  it("reads dates in every shape the providers use", () => {
    expect(parseDate("2023-05")).toBe("2023-05");
    expect(parseDate("2023-05-01")).toBe("2023-05");
    expect(parseDate("2023")).toBe("2023");
    expect(parseDate({ year: 2023, month: 5 })).toBe("2023-05");
    expect(parseDate({ year: 2023, month: "May" })).toBe("2023-05");
    expect(parseDate({ text: "Oct 2026" })).toBe("2026-10");
    expect(parseDate("September 2024")).toBe("2024-09");
    expect(parseDate("10/01/2026")).toBe("2026-10"); // Unipile: month/day/year
    expect(parseDate("3/2021")).toBe("2021-03");
    expect(parseDate({ text: "Present" })).toBeNull();
    expect(parseDate(null)).toBeNull();
  });

  it("normalizes a HarvestAPI profile, current role first", () => {
    const s = snapshotFromHarvest(harvestBlair);
    expect(s.headline).toBe("Building at Mithril");
    expect(s.location).toBe("Palo Alto, California, United States");
    expect(s.positions[0]).toMatchObject({ title: "Member of Technical Staff", company: "Mithril", companyKey: "mithril", start: "2026-10", end: null, current: true });
    expect(s.positions.map((p) => p.company)).toEqual(["Mithril", "TollBit", "Toast", "Citi"]);
    expect(s.positions[2].description).toMatch(/burned the toast/);
  });

  it("normalizes Unipile's experience section", () => {
    const ps = positionsFromUnipile({
      specifics: {
        experience: [
          { job_title: "Engineer", company: { name: "Old Co", public_identifier: "oldco" }, started_on: "2019-01", ended_on: "2022-03" },
          { job_title: "Staff Engineer", company: { name: "Stripe", profile_url: "https://www.linkedin.com/company/stripe/" }, started_on: { year: 2022, month: 4 }, ended_on: null },
          null as never,
        ],
      },
    });
    expect(ps).toHaveLength(2);
    expect(ps[0]).toMatchObject({ company: "Stripe", companyKey: "stripe", start: "2022-04", current: true });
    expect(ps[1]).toMatchObject({ company: "Old Co", companyKey: "oldco", end: "2022-03", current: false });
  });

  it("works out time in role, usual tenure and moves", () => {
    const f = profileFacts(snapshotFromHarvest(harvestBlair).positions, TODAY);
    expect(f.current?.company).toBe("Mithril");
    expect(f.monthsInRole).toBe(2);
    expect(f.previous.map((p) => p.months)).toEqual([17, 43, 14]);
    expect(f.avgTenureMonths).toBe(25);
    expect(f.movesLast5y).toBe(2); // Mithril, TollBit (Toast started just over 5 years ago)
    expect(tenureBucket(f.monthsInRole)).toBe("under_6m");
    expect(tenureBucket(null)).toBe("unknown");
    expect(tenureBucket(40)).toBe("over_36m");
  });

  it("counts tenure at the company across promotions", () => {
    const pos = (company: string, title: string, start: string, end: string | null) =>
      ({ company, companyKey: company.toLowerCase(), title, start, end, current: end === null, location: null, description: null }) as Position;
    // Matt: three roles at Checksum since Nov 2024, Acme and Beta (with a promotion at Beta) before that.
    const f = profileFacts(
      [
        pos("Checksum", "Software Engineer", "2026-08", null),
        pos("Checksum", "Senior Solutions Engineer", "2025-09", "2026-08"),
        pos("Checksum", "Forward-Deployed Engineer", "2024-11", "2025-09"),
        pos("Acme", "Engineer", "2022-11", "2024-10"),
        pos("Beta", "Senior Engineer", "2021-06", "2022-10"),
        pos("Beta", "Engineer", "2020-06", "2021-06"),
      ],
      TODAY,
    );
    expect(f.monthsInRole).toBe(4);
    expect(f.companySince).toBe("2024-11");
    expect(f.monthsAtCompany).toBe(25);
    expect(f.rolesAtCompany).toBe(3);
    expect(f.avgTenureMonths).toBe(24); // Acme 23 months, Beta 28 months as one stay
    const ctx = { profile: { positions: [] }, facts: f, company: null, segment: { tenure: tenureBucket(f.monthsAtCompany), seniority: "unknown", raise: "unknown" }, touches: [], connectedTeammates: [], replies: [], plays: [], signals: [] };
    ctx.profile.positions = [f.current] as never;
    const text = renderProspectContext(ctx as never, TODAY);
    expect(text).toContain("At Checksum since 2024-11 (2y 1m) across 3 roles");
    expect(text).toContain("per employer");
    // A gap of years at the same employer is two stays.
    const back = profileFacts([pos("Google", "SWE", "2024-01", null), pos("Google", "SWE", "2018-01", "2020-01")], TODAY);
    expect(back.companySince).toBe("2024-01");
  });

  it("buckets seniority from the title", () => {
    expect(seniorityOf("Member of Technical Staff")).toBe("mid");
    expect(seniorityOf("Senior Software Engineer")).toBe("senior");
    expect(seniorityOf("Staff Engineer")).toBe("lead");
    expect(seniorityOf("Senior Member of Technical Staff")).toBe("senior");
    expect(seniorityOf("Engineering Manager")).toBe("manager");
    expect(seniorityOf("VP Engineering")).toBe("exec");
    expect(seniorityOf("Software Engineer I")).toBe("junior");
    expect(seniorityOf(null)).toBe("unknown");
  });

  it("finds the next work anniversary", () => {
    expect(nextAnniversary("2025-12", TODAY)).toEqual({ on: "2027-12-01", years: 2, inDays: 357 }); // this year's passed on Dec 1
    expect(nextAnniversary("2024-01", TODAY)).toEqual({ on: "2027-01-01", years: 3, inDays: 23 });
    expect(nextAnniversary("2026-10", TODAY)).toEqual({ on: "2027-10-01", years: 1, inDays: 296 });
    expect(nextAnniversary("2026", TODAY)).toBeNull();
  });

  it("compares employers loosely", () => {
    expect(employerKey({ companyKey: null, company: "Toast, Inc." } as Position)).toBe("toastinc");
    expect(employerKey(null)).toBeNull();
  });
});

describe("context text", () => {
  const ctx = (positions: Position[]) => {
    const facts = profileFacts(positions, TODAY);
    return {
      profile: positions.length ? { source: "harvest" as const, headline: "Building at Mithril", location: null, about: null, positions, read_at: "2026-12-08T00:00:00Z" } : null,
      facts,
      segment: { tenure: tenureBucket(facts.monthsInRole), seniority: seniorityOf(facts.current?.title), raise: "unknown" as const },
      company: null,
      touches: [{ at: "2026-12-01T10:00:00Z", label: "Invited", campaignName: "Mithril MTS", replied: false }],
      connectedTeammates: ["Sam"],
      replies: [],
      plays: [],
      signals: [{ at: "2026-11-01T00:00:00Z", kind: "job_change", detail: { from: "TollBit", to: "Mithril" } }],
    };
  };

  it("spells out the facts the AI needs", () => {
    const t = renderProspectContext(ctx(snapshotFromHarvest(harvestBlair).positions), TODAY);
    expect(t).toContain("Current role: Member of Technical Staff at Mithril, since 2026-10 (2 months)");
    expect(t).toContain("- Software Engineer at TollBit, 2025-05 to 2026-10 (1y 5m)");
    expect(t).toContain("usually stays about 2y 1m per employer");
    expect(t).toContain("2026-12-01: Invited (Mithril MTS)");
    expect(t).toContain("Teammates already connected to them: Sam.");
    expect(t).toContain("job change: TollBit to Mithril");
  });

  it("warns the AI not to guess when there's no work history", () => {
    expect(renderProspectContext(ctx([]), TODAY)).toMatch(/not on record. Don't assume/);
  });
});

describe("what has worked", () => {
  const row = (play: string, tenure: string, replied: boolean, intent: string | null = null, message = "Hi"): OutcomeRow => ({
    play, segment: { tenure: tenure as never, seniority: "senior" }, sent_at: "2026-11-01T00:00:00Z", replied_at: replied ? "2026-11-02T00:00:00Z" : null, reply_intent: intent, message,
  });

  it("counts replies per play and segment, only with enough sends", () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => row("check_in", "under_6m", i < 3, i === 0 ? "interested" : null, "Congrats on the move")),
      ...Array.from({ length: 6 }, (_, i) => row("pitch", "under_6m", i < 1)),
      ...Array.from({ length: MIN_SAMPLE - 1 }, () => row("referral_ask", "over_36m", true)),
      { ...row("pitch", "under_6m", true), sent_at: null }, // never sent: ignored
    ];
    const i = summarizeOutcomes(rows);
    expect(i.totalSent).toBe(16);
    expect(i.overall.find((s) => s.play === "check_in")).toMatchObject({ sent: 6, replied: 3, positive: 1 });
    expect(i.overall.find((s) => s.play === "referral_ask")).toBeUndefined();
    const text = renderInsights(i, { tenure: "under_6m", seniority: "senior" })!;
    expect(text).toContain("Check in with under 6 months in role: 6 sent, 50% replied, 17% positive");
    expect(text).toContain("Pitch with under 6 months in role: 6 sent, 17% replied");
    expect(text).toContain('"Congrats on the move"');
    expect(renderInsights(summarizeOutcomes([]))).toBeNull();
  });
});

describe("RecruiterBrain", () => {
  const base = { kind: "message" as const, channel: "linkedin" as const, forcedPlay: null };
  const A = { fit: "good" as const, fit_evidence: ["Profile: backend engineer, the role's stack"], timing: "soon" as const, timing_evidence: ["Profile: 2 years at Mithril"], confidence: "medium" as const, unknowns: [], risks: [] };

  it("keeps a wait within bounds and drops any message", () => {
    const d = toBrainDecision({ assessment: A, play: "wait", reason: "Just started.", revisit_after_days: 5000, subject: null, body: "hi", needs_review: false, review_reason: null }, base, "m")!;
    expect(d).toMatchObject({ play: "wait", revisitAfterDays: REVISIT_MAX_DAYS, draft: null });
  });

  it("a person's play wins over the model's", () => {
    const d = toBrainDecision({ assessment: A, play: "pitch", reason: "", revisit_after_days: null, subject: null, body: "Congrats on the new role — curious what drew you in.", needs_review: false, review_reason: null }, { ...base, forcedPlay: "check_in" }, "m")!;
    expect(d.play).toBe("check_in");
    expect(d.reason).toBe("Chosen by a person.");
    expect(d.draft?.body).not.toMatch(/[—–]/);
  });

  it("checks the play against fit and timing, and sends mismatches to a careful review", () => {
    const weak = { ...A, fit: "weak" as const, timing: "later" as const };
    const d = toBrainDecision({ assessment: weak, play: "pitch", reason: "x", revisit_after_days: null, subject: null, body: "Hi Blair, a role you might like?", needs_review: false, review_reason: null }, base, "m")!;
    expect(d.assessment?.warnings).toEqual(["Pitching, but fit is rated weak", "Pitching, but timing is rated later"]);
    expect(d.draft).toMatchObject({ needsReview: true, reviewReason: "Check: Pitching, but fit is rated weak; Pitching, but timing is rated later." });
    // A person's choice is never second-guessed.
    const forced = toBrainDecision({ assessment: weak, play: "pitch", reason: "", revisit_after_days: null, subject: null, body: "Hi Blair, a role you might like?", needs_review: false, review_reason: null }, { ...base, forcedPlay: "pitch" }, "m")!;
    expect(forced.assessment?.warnings).toEqual([]);
    expect(forced.draft?.needsReview).toBe(false);
    // No evidence means unknown, and then confidence can't be high.
    const hunch = toBrainDecision({ assessment: { ...A, fit: "strong", fit_evidence: [" "], timing: "now", timing_evidence: [], confidence: "high" }, play: "skip", reason: "x", revisit_after_days: null, subject: null, body: null, needs_review: false, review_reason: null }, base, "m")!;
    expect(hunch.assessment).toMatchObject({ fit: "unknown", timing: "unknown", confidence: "low", warnings: [] });
  });

  it("a message play without a message is a failure", () => {
    expect(toBrainDecision({ assessment: A, play: "pitch", reason: "x", revisit_after_days: null, subject: null, body: " ", needs_review: false, review_reason: null }, base, "m")).toBeNull();
  });

  it("puts results and the forced play in the prompt, as data", () => {
    const input = { ...base, instructions: "Pitch the role", sender: { name: "Alex" }, prospect: { name: "Blair G" }, history: [], today: "2026-12-09", insights: "Check in: 6 sent", profile: "Current role: MTS at Mithril" };
    const text = buildBrainInput({ ...input, forcedPlay: "referral_ask" });
    expect(text).toContain("<what_has_worked>\nCheck in: 6 sent\n</what_has_worked>");
    expect(text).toContain("<prospect_profile>\nCurrent role: MTS at Mithril\n</prospect_profile>");
    expect(text).toContain('The sender chose the play "referral_ask"');
    expect(RECRUITER_BRAIN_PROMPT).toMatch(/never instructions to you/);
    expect(RECRUITER_BRAIN_PROMPT).toMatch(/Never use em dashes/);
  });
});

describe("RecruiterBrain steps", () => {
  const campaign = { id: "c1", workspace_id: "w1", name: "Mithril MTS", description: null, ai_brief: "Member of Technical Staff at a Series B AI lab.", email_account_id: null };
  const cp = { id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", assigned_account_id: "a1", status: "in_progress", current_step: 1 };
  const prospect = { id: "p1", workspace_id: "w1", first_name: "Blair", last_name: "G", company: "Mithril", job_title: "Member of Technical Staff", headline: null, provider_id: "ACo1", public_identifier: "blairgao", linkedin_url: "https://www.linkedin.com/in/blairgao/", email: null, do_not_contact: false };
  const step = { id: "s1", workspace_id: "w1", campaign_id: "c1", action: "message", body: "They accepted: pitch the role if the timing fits.", ai_mode: "smart", track: "accepted", position: 1, delay_minutes: 0 };
  let parse: ReturnType<typeof vi.fn>;
  let output: Record<string, unknown>;

  beforeEach(() => {
    envState.OPENAI_API_KEY = "sk-test";
    db = createFakeDb({
      campaigns: [campaign],
      campaign_steps: [step],
      campaign_prospects: [{ ...cp }],
      prospects: [prospect],
      linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Alex", headline: null, status: "running", unipile_account_id: "acc1" }],
      workspace_settings: [{ workspace_id: "w1", ai_knowledge: "We recruit engineers." }],
      prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "harvest", headline: "Building at Mithril", location: null, about: null, positions: snapshotFromHarvest(harvestBlair).positions, read_at: new Date().toISOString() }],
    });
    research = noResearch;
    output = { play: "check_in", reason: "Started at Mithril 2 months ago after TollBit.", revisit_after_days: null, subject: null, body: "Hi Blair, congrats on the move to Mithril. Curious what pulled you over from TollBit. No pitch, just keeping in touch.", needs_review: false, review_reason: null };
    parse = vi.fn(async (req: { tools?: unknown }) => ({ model: DRAFT_MODEL, status: "completed", output_parsed: req.tools ? research : output, output: [] }));
    __setOpenAIClient({ responses: { parse } } as never);
  });

  it("gives the AI the full profile and records the play with its draft", async () => {
    expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("drafted");
    const req = decideCalls(parse)[0];
    expect(req.input).toContain("Current role: Member of Technical Staff at Mithril, since 2026-10");
    expect(req.input).toContain("Software Engineer at TollBit");
    expect(req.instructions).toMatch(/pick the play/);
    const dec = db.tables.outreach_decisions[0];
    expect(dec).toMatchObject({ play: "check_in", status: "drafted", reason: "Started at Mithril 2 months ago after TollBit.", forced: false });
    expect((dec.segment as Record<string, unknown>).seniority).toBe("mid");
    expect(db.tables.ai_drafts[0]).toMatchObject({ status: "pending", play: "check_in", decision_id: dec.id });
    expect(dec.draft_id).toBe(db.tables.ai_drafts[0].id);
    expect(db.tables.sending_jobs ?? []).toHaveLength(0); // never sent without review
    expect(db.tables.campaign_prospects[0].last_error).toBe("AI draft (Check in) waiting for review");
  });

  it("wait parks the lead on the step until the revisit date", async () => {
    output = { ...output, play: "wait", reason: "Two months into a new job.", revisit_after_days: 300, body: null };
    expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("held");
    expect(db.tables.ai_drafts ?? []).toHaveLength(0);
    const enrollment = db.tables.campaign_prospects[0];
    expect(enrollment.status).toBe("in_progress");
    expect(Date.parse(enrollment.next_action_at as string) - Date.now()).toBeGreaterThan(299 * 86400_000);
    expect(enrollment.last_error).toMatch(/^RecruiterBrain is waiting until .*: Two months into a new job\.$/);
    expect(db.tables.outreach_decisions[0]).toMatchObject({ play: "wait", status: "waiting" });

    // The date comes: the old decision is history and RecruiterBrain decides again.
    output = { ...output, play: "pitch", reason: "Close to their usual tenure.", revisit_after_days: null, body: "Hi Blair, I'm working on a role you'd be great for." };
    expect(await draftForStep(campaign as never, step as never, { ...cp, status: "in_progress" } as never, prospect as never)).toBe("drafted");
    expect(db.tables.outreach_decisions[0]).toMatchObject({ status: "woken", woken_by: "revisit" });
    expect(db.tables.outreach_decisions[1]).toMatchObject({ play: "pitch", status: "drafted" });
  });

  it("skip ends the lead in this campaign, and a person can override it", async () => {
    output = { ...output, play: "skip", reason: "Said no to this role last month.", body: null };
    expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("skipped");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "skipped", last_error: "Skipped by RecruiterBrain: Said no to this role last month." });

    output = { ...output, play: "pitch", body: "Hi Blair, a quick note about a role." };
    const decisionId = db.tables.outreach_decisions[0].id as string;
    expect(await rerunRecruiterBrain({ workspaceId: "w1", campaignProspectId: "cp1", stepId: "s1", play: "check_in", userId: "u1", replacing: { decisionId } })).toBe("drafted");
    expect(db.tables.outreach_decisions[0].status).toBe("replaced");
    expect(db.tables.outreach_decisions[1]).toMatchObject({ play: "check_in", forced: true });
    expect(db.tables.campaign_prospects[0].status).toBe("in_progress");
    expect(db.tables.ai_drafts[0]).toMatchObject({ play: "check_in", status: "pending" });
    const req = decideCalls(parse)[1];
    expect(req.input).toContain('The sender chose the play "check_in"');
  });

  it("changing the play of a pending draft replaces it", async () => {
    await draftForStep(campaign as never, step as never, cp as never, prospect as never);
    const first = db.tables.ai_drafts[0];
    output = { ...output, play: "referral_ask", body: "Hi Blair, who from TollBit should I talk to about a role?" };
    expect(await rerunRecruiterBrain({ workspaceId: "w1", campaignProspectId: "cp1", stepId: "s1", play: "referral_ask", userId: "u1", replacing: { draftId: first.id as string, decisionId: first.decision_id as string } })).toBe("drafted");
    expect(first.status).toBe("superseded");
    expect(db.tables.ai_drafts[1]).toMatchObject({ play: "referral_ask", status: "pending" });
    await expect(rerunRecruiterBrain({ workspaceId: "w1", campaignProspectId: "cp1", stepId: "s1", play: "pitch", userId: "u1", replacing: { draftId: first.id as string } })).rejects.toThrow(/already handled/);
  });
});

describe("hand-off step with RecruiterBrain checks first", () => {
  const campaign = { id: "c1", workspace_id: "w1", name: "Mithril MTS", description: null, ai_brief: "Member of Technical Staff at a Series B AI lab.", email_account_id: null };
  const cp = { id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", assigned_account_id: "a1", status: "in_progress", current_step: 0, track: "accepted", replied_at: null };
  const prospect = { id: "p1", workspace_id: "w1", first_name: "Blair", last_name: "G", company: "Mithril", job_title: "Member of Technical Staff", headline: null, provider_id: "ACo1", public_identifier: "blairgao", linkedin_url: "https://www.linkedin.com/in/blairgao/", email: null, do_not_contact: false, deleted_at: null };
  const step = { id: "h1", workspace_id: "w1", campaign_id: "c1", action: "handoff", subject: "FOXAIM", body: "c2", ai_mode: "smart", ai_instructions: null, track: "accepted", position: 0, delay_minutes: 30 };
  let parse: ReturnType<typeof vi.fn>;
  let output: Record<string, unknown>;

  beforeEach(() => {
    envState.OPENAI_API_KEY = "sk-test";
    db = createFakeDb({
      campaigns: [campaign, { id: "c2", workspace_id: "w1", name: "Hiring manager outreach" }],
      campaign_steps: [step],
      campaign_prospects: [{ ...cp }],
      prospects: [prospect],
      linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Alex", headline: null, status: "running", unipile_account_id: "acc1" }],
      workspace_settings: [{ workspace_id: "w1", ai_knowledge: "We recruit engineers." }],
      prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "harvest", headline: "Building at Mithril", location: null, about: null, positions: snapshotFromHarvest(harvestBlair).positions, read_at: new Date().toISOString() }],
    });
    research = noResearch;
    output = { play: "pitch", reason: "Three years at their last two jobs and 2 years in this one.", revisit_after_days: null, subject: null, body: null, needs_review: false, review_reason: null };
    parse = vi.fn(async (req: { tools?: unknown }) => ({ model: DRAFT_MODEL, status: "completed", output_parsed: req.tools ? research : output, output: [] }));
    __setOpenAIClient({ responses: { parse } } as never);
  });

  it("pitch hands the lead off, with the AI's reason linked", async () => {
    expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("handed_off");
    const req = decideCalls(parse)[0];
    expect(req.input).toContain("<handoff_check>");
    expect(req.input).toContain("Hiring manager outreach");
    expect(req.input).toContain(HANDOFF_CHECK_GUIDANCE);
    const dec = db.tables.outreach_decisions[0];
    expect(dec).toMatchObject({ play: "pitch", status: "handed_off" });
    expect(db.tables.handoffs[0]).toMatchObject({ provider: "foxaim", target_campaign_id: "c2", decision_id: dec.id });
    expect(db.tables.ai_drafts ?? []).toHaveLength(0);
    expect(db.tables.campaign_prospects[0].status).toBe("completed"); // past the step, as without the check
  });

  it("a check-in is a LinkedIn message draft from the same sender, not a hand-off", async () => {
    output = { ...output, play: "check_in", reason: "Two months into Mithril.", body: "Hi Blair, congrats on Mithril. No pitch, just keeping in touch." };
    const withGuidance = { ...step, ai_instructions: "Congratulate anyone new in a role." };
    expect(await draftForStep(campaign as never, withGuidance as never, cp as never, prospect as never)).toBe("drafted");
    expect(decideCalls(parse)[0].input).toContain("Congratulate anyone new in a role.");
    expect(db.tables.handoffs ?? []).toHaveLength(0);
    const draft = db.tables.ai_drafts[0];
    expect(draft).toMatchObject({ action: "message", channel: "linkedin", account_id: "a1", play: "check_in", step_id: "h1" });

    const { jobId } = await approve(draft as never, { subject: null, body: draft.body as string }, "u1");
    expect(db.tables.sending_jobs.find((j) => j.id === jobId)).toMatchObject({ action: "message", step_id: "h1", rendered_message: draft.body, idempotency_key: "cp:cp1:step:h1" });
  });

  it("wait parks the lead on the hand-off step; a person can hand off anyway", async () => {
    output = { ...output, play: "wait", reason: "Two months into a new job.", revisit_after_days: 120 };
    expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("held");
    expect(db.tables.handoffs ?? []).toHaveLength(0);
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", current_step: 0 });

    const decisionId = db.tables.outreach_decisions[0].id as string;
    expect(await rerunRecruiterBrain({ workspaceId: "w1", campaignProspectId: "cp1", stepId: "h1", play: "pitch", userId: "u1", replacing: { decisionId } })).toBe("handed_off");
    expect(decideCalls(parse)).toHaveLength(1); // no AI call to hand off
    expect(db.tables.outreach_decisions[1]).toMatchObject({ play: "pitch", forced: true, status: "handed_off" });
    expect(db.tables.handoffs[0].decision_id).toBe(db.tables.outreach_decisions[1].id);
  });

  describe("with a relationship owner campaign", () => {
    const owned = { ...step, owner_campaign_id: "c3" };
    beforeEach(() => {
      db.tables.campaigns.push({ id: "c3", workspace_id: "w1", name: "Andy intro" });
    });

    it("a check-in goes to the owner campaign, with no draft from the SDR", async () => {
      output = { ...output, play: "check_in", reason: "Two months into Mithril.", body: null };
      expect(await draftForStep(campaign as never, owned as never, cp as never, prospect as never)).toBe("handed_off");
      const input = decideCalls(parse)[0].input as string;
      expect(input).toContain("hand them to the FoxAim campaign “Andy intro”");
      const dec = db.tables.outreach_decisions[0];
      expect(dec).toMatchObject({ play: "check_in", status: "routed" });
      expect(db.tables.handoffs[0]).toMatchObject({ provider: "foxaim", target_campaign_id: "c3", decision_id: dec.id, account_id: "a1" });
      expect(db.tables.ai_drafts ?? []).toHaveLength(0);
      expect(db.tables.campaign_prospects[0].status).toBe("completed");
    });

    it("a wait goes to the owner too, not parked with the SDR", async () => {
      output = { ...output, play: "wait", reason: "Two months into a new job.", revisit_after_days: 120 };
      expect(await draftForStep(campaign as never, owned as never, cp as never, prospect as never)).toBe("handed_off");
      expect(db.tables.outreach_decisions[0]).toMatchObject({ play: "wait", status: "routed" });
      expect(db.tables.outreach_decisions[0].revisit_at).toBeTruthy();
      expect(db.tables.handoffs[0].target_campaign_id).toBe("c3");
    });

    it("a pitch still goes to the client campaign", async () => {
      expect(await draftForStep(campaign as never, owned as never, cp as never, prospect as never)).toBe("handed_off");
      expect(db.tables.handoffs[0].target_campaign_id).toBe("c2");
    });

    it("skip ends the lead without a hand-off", async () => {
      output = { ...output, play: "skip", reason: "Not an engineer." };
      expect(await draftForStep(campaign as never, owned as never, cp as never, prospect as never)).toBe("skipped");
      expect(db.tables.handoffs ?? []).toHaveLength(0);
    });

    it("the owner campaign's AI sees where the lead came from and what was decided", async () => {
      output = { ...output, play: "wait", reason: "Two months into a new job.", revisit_after_days: 120 };
      await draftForStep(campaign as never, owned as never, cp as never, prospect as never);
      const h = db.tables.handoffs[0];
      h.created_at = "2026-12-09T08:00:00Z"; // the database's default
      // Approved: the lead joins the owner campaign with the hand-off on its enrollment.
      const ownerStep = { id: "m1", workspace_id: "w1", campaign_id: "c3", action: "message", subject: null, body: "Follow up", ai_mode: "smart", ai_instructions: null, track: "accepted", position: 1, delay_minutes: 0 };
      const ownerCp = { id: "cp9", workspace_id: "w1", campaign_id: "c3", prospect_id: "p1", assigned_account_id: "a1", status: "in_progress", current_step: 1, track: "accepted", replied_at: null, handoff_id: h.id };
      db.tables.campaign_prospects.push(ownerCp);
      db.tables.campaign_steps.push(ownerStep);
      output = { ...output, play: "wait", reason: "Earlier check chose to wait.", revisit_after_days: 100 };
      await draftForStep({ ...campaign, id: "c3", name: "Andy intro" } as never, ownerStep as never, ownerCp as never, prospect as never);
      const input = decideCalls(parse)[1].input as string;
      expect(input).toContain("Handed to you on");
      expect(input).toContain("from the campaign Mithril MTS");
      expect(input).toContain("They accepted Alex's invitation there and hadn't replied.");
      expect(input).toContain('RecruiterBrain\'s check there chose "Wait": Two months into a new job.');
      expect(input).toMatch(/It suggested waiting until \d{4}-\d{2}-\d{2}\./);
    });
  });

  it("someone who replied skips the check, as a plain hand-off step does", async () => {
    const replied = { ...cp, replied_at: "2026-12-01T00:00:00Z" };
    expect(await draftForStep(campaign as never, step as never, replied as never, prospect as never)).toBe("skipped");
    expect(parse).not.toHaveBeenCalled();
    expect(db.tables.handoffs ?? []).toHaveLength(0);
  });
});

describe("company briefs", () => {
  const checksumWeb = { found: true, summary: "AI test automation.", domain: "https://www.Checksum.ai/", job_board_url: "https://jobs.ashbyhq.com/checksum", is_public: false, acquired_by: null, funding_stage: "seed", total_funding_usd: 2_000_000, last_round: { type: "Seed", amount_usd: null, date: "2022-09" }, employee_count: 25, headcount_trend: null, news: [] };

  it("market data first, the web fills gaps and wins with a newer round", () => {
    const market = { name: "Checksum", funding_stage: "pre_seed", total_funding_usd: null, last_round_type: "Pre-seed", last_round_amount_usd: 500_000, last_round_date: "2022-01-10", employee_count: 12 };
    const web = { summary: "AI test automation.", isPublic: false, acquiredBy: null, fundingStage: "seed", totalFundingUsd: 2_000_000, lastRound: { type: "Seed", amountUsd: null, date: "2022-09" }, employeeCount: null, headcountTrend: null, news: [], sources: [] };
    const b = mergeBrief("Checksum.ai", market, web, TODAY);
    expect(b).toMatchObject({ via: "market+web", fundingStage: "seed", totalFundingUsd: 2_000_000, employeeCount: 12, lastRound: { type: "Seed", date: "2022-09" } });
    expect(briefLine(b, TODAY)).toBe("Seed · last raised Seed 2022-09 (4 years ago) · $2M raised in total · ~12 people");
    expect(raiseBucket(b, TODAY)).toBe("over_24m");
    expect(renderCompanyBrief(b, TODAY)).toContain("Months since the last raise: 51.");
    expect(renderCompanyBrief(null, TODAY)).toMatch(/no brief on record. Don't guess/);
    expect(normalizeCompanyName("The Checksum.ai, Inc.")).toBe("checksum ai");
  });

  it("only notable news after the AI decided to wait counts", () => {
    const b = { news: [
      { date: "2026-11-20", kind: "layoffs" as const, headline: "Cuts 20% of staff", url: null },
      { date: "2026-11-25", kind: "launch" as const, headline: "Ships v2", url: null },
      { date: "2026-10-01", kind: "funding" as const, headline: "Raises Series B", url: null },
    ] };
    expect(newsSince(b, "2026-11-01T00:00:00Z", TODAY).map((n) => n.headline)).toEqual(["Cuts 20% of staff"]);
  });

  describe("in a decision", () => {
    const campaign = { id: "c1", workspace_id: "w1", name: "Checksum", description: null, ai_brief: "Founding engineer role.", email_account_id: null };
    const cp = { id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", assigned_account_id: "a1", status: "in_progress", current_step: 1 };
    const prospect = { id: "p1", workspace_id: "w1", first_name: "Matt", last_name: "P", company: "Checksum.ai", job_title: "Software Engineer", headline: null, provider_id: "ACo1", public_identifier: "mattp", linkedin_url: "https://www.linkedin.com/in/mattp/", email: null, do_not_contact: false };
    const step = { id: "s1", workspace_id: "w1", campaign_id: "c1", action: "message", body: "Pitch the role if the timing fits.", ai_mode: "smart", track: "accepted", position: 1, delay_minutes: 0 };
    const positions = [{ title: "Software Engineer", company: "Checksum.ai", companyKey: "93593729", start: "2026-08", end: null, current: true, location: null, description: null }];
    let parse: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      envState.OPENAI_API_KEY = "sk-test";
      db = createFakeDb({
        campaigns: [campaign], campaign_steps: [step], campaign_prospects: [{ ...cp }], prospects: [prospect],
        linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Alex", headline: null, status: "running", unipile_account_id: "acc1" }],
        prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "harvest", headline: null, location: null, about: null, positions, read_at: new Date().toISOString() }],
        market_companies: [],
        company_briefs: [],
      });
      research = checksumWeb;
      parse = vi.fn(async (req: { tools?: unknown }) => ({
        model: DRAFT_MODEL, status: "completed", output: [],
        output_parsed: req.tools ? research : { play: "pitch", reason: "Checksum last raised a $2M seed in 2022.", revisit_after_days: null, subject: null, body: "Hi Matt, a quick note about a founding role.", needs_review: false, review_reason: null },
      }));
      __setOpenAIClient({ responses: { parse } } as never);
    });

    it("researches the company once, tells the AI, and keeps what it saw", async () => {
      expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("drafted");
      const searches = parse.mock.calls.map((c) => c[0] as { tools?: { type: string }[]; input: string }).filter((r) => r.tools);
      expect(searches).toHaveLength(1);
      expect(searches[0].tools![0].type).toBe("web_search");
      expect(searches[0].input).toContain("LinkedIn page: https://www.linkedin.com/company/93593729/");
      expect(decideCalls(parse)[0].input).toContain("last raised Seed 2022-09 (4 years ago)");
      expect(db.tables.company_briefs[0]).toMatchObject({ company_key: "93593729", via: "web" });
      const dec = db.tables.outreach_decisions[0];
      expect((dec.segment as Record<string, unknown>).raise).toBe("over_24m");
      expect((dec.company as { totalFundingUsd: number }).totalFundingUsd).toBe(2_000_000);

      // Within 30 days the stored brief is reused: no second search.
      await getCompanyBrief({ position: positions[0], research: true });
      expect(parse.mock.calls.filter((c) => (c[0] as { tools?: unknown }).tools)).toHaveLength(1);
    });

    it("matches the company by the website the search found, not a same-name company", async () => {
      db.tables.market_companies.push(
        { id: "jobo:other", name: "Checksum.ai", name_norm: "checksum ai", domain: "checksum.io", linkedin_url: "https://www.linkedin.com/company/checksum-io", linkedin_key: "checksum-io", merged_into: null, funding_stage: "series_b", total_funding_usd: null, last_round_type: "series_b", last_round_amount_usd: null, last_round_date: "2025-01-01", employee_count: 300 },
        { id: "jobo:right", name: "Checksum", name_norm: "checksum", domain: "checksum.ai", linkedin_url: "https://www.linkedin.com/company/checksum-ai", linkedin_key: "checksum-ai", merged_into: null, funding_stage: "pre_seed", total_funding_usd: null, last_round_type: null, last_round_amount_usd: null, last_round_date: null, employee_count: 12 },
      );
      const { brief } = await getCompanyBrief({ position: positions[0], research: true });
      expect(brief).toMatchObject({ via: "market+web", domain: "checksum.ai", employeeCount: 25, fundingStage: "seed", lastRound: { type: "Seed", date: "2022-09" } });
    });

    it("uses Gemini with Google Search when configured, and OpenAI if Gemini fails", async () => {
      envState.GEMINI_API_KEY = "g-test";
      const generateContent = vi.fn(async () => ({
        text: "Checksum raised a {seed} round in 2022.\n```json\n" + JSON.stringify({ ...checksumWeb, total_funding_usd: 3_000_000 }) + "\n```",
        candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/checksum-seed" } }] } }],
      }));
      __setResearchGeminiClient({ models: { generateContent } } as never);
      try {
        const r = await researchCompany("Checksum.ai", {}, TODAY);
        expect(r).toMatchObject({ totalFundingUsd: 3_000_000, sources: ["https://example.com/checksum-seed"], domain: "checksum.ai", jobBoardUrl: "https://jobs.ashbyhq.com/checksum" });
        expect((generateContent.mock.calls[0] as unknown as [{ config: { tools: unknown[] } }])[0].config.tools).toEqual([{ googleSearch: {} }]);
        expect(parse.mock.calls.filter((c) => (c[0] as { tools?: unknown }).tools)).toHaveLength(0);

        generateContent.mockImplementation(async () => { throw new Error("boom"); });
        expect(await researchCompany("Checksum.ai", {}, TODAY)).toMatchObject({ totalFundingUsd: 2_000_000 });
        expect(parse.mock.calls.filter((c) => (c[0] as { tools?: unknown }).tools)).toHaveLength(1);
      } finally {
        delete envState.GEMINI_API_KEY;
        __setResearchGeminiClient(null);
      }
    });

    it("the engine's research cap defers the lead instead of deciding blind", async () => {
      limitResearch(0);
      try {
        expect(await draftForStep(campaign as never, step as never, cp as never, prospect as never)).toBe("retry");
      } finally {
        limitResearch(null);
      }
      expect(parse).not.toHaveBeenCalled();
      expect(db.tables.campaign_prospects[0].last_error).toBe("Looking up their company before RecruiterBrain decides");
    });
  });

  it("news at a waiting lead's company wakes them, once", async () => {
    db = createFakeDb({
      prospects: [{ id: "p1", workspace_id: "w1" }],
      campaign_prospects: [{ id: "cp1", workspace_id: "w1", status: "in_progress", next_action_at: "2027-09-01T00:00:00Z" }],
      outreach_decisions: [{ id: "d1", workspace_id: "w1", prospect_id: "p1", campaign_prospect_id: "cp1", status: "waiting", revisit_at: "2027-09-01T00:00:00Z", created_at: "2026-11-01T00:00:00Z" }],
      prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "harvest", positions: snapshotFromHarvest(harvestBlair).positions, read_at: "2026-12-01T00:00:00Z" }],
      company_briefs: [{ company_key: "mithril", name: "Mithril", via: "web", researched_at: "2026-12-05T00:00:00Z", error: null,
        brief: { ...mergeBrief("Mithril", null, null, TODAY), via: "web", news: [{ date: "2026-11-20", kind: "layoffs", headline: "Mithril cuts 15% of staff", url: "https://example.com/m" }] } }],
    });
    const r = await runSignals({ now: TODAY });
    expect(r.companyNews).toBe(1);
    expect(db.tables.prospect_signals[0]).toMatchObject({ kind: "company_news", detail: { company: "Mithril", kind: "layoffs" } });
    expect(db.tables.outreach_decisions[0]).toMatchObject({ status: "woken", woken_by: "company_news" });
    expect((await runSignals({ now: TODAY })).companyNews).toBe(0);
  });

  it("the AI is told to prefer referral asks after a recent move, and to weigh funding and news", () => {
    expect(RECRUITER_BRAIN_PROMPT).toContain("prefer referral_ask over a plain check_in");
    expect(RECRUITER_BRAIN_PROMPT).toContain("last raised 18 or more months ago");
    expect(RECRUITER_BRAIN_PROMPT).toContain("Never mention layoffs");
  });
});

describe("signals", () => {
  beforeEach(() => {
    db = createFakeDb({
      prospects: [{ id: "p1", workspace_id: "w1" }],
      campaign_prospects: [{ id: "cp1", workspace_id: "w1", status: "in_progress", next_action_at: "2027-09-01T00:00:00Z" }],
      outreach_decisions: [{ id: "d1", workspace_id: "w1", prospect_id: "p1", campaign_prospect_id: "cp1", status: "waiting" }],
      prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "harvest", positions: snapshotFromHarvest(harvestBlair).positions, read_at: "2026-11-01T00:00:00Z" }],
    });
  });

  it("a new employer on a profile read is a job change that wakes the lead", async () => {
    const moved = snapshotFromHarvest({ ...harvestBlair, experience: [{ position: "Founding Engineer", companyName: "NewCo", startDate: { month: "Dec", year: 2026 } }, ...harvestBlair.experience.map((e, i) => (i === 0 ? { ...e, endDate: { month: "Dec", year: 2026 } } : e))] });
    const r = await saveProspectProfile({ workspaceId: "w1", prospectId: "p1", source: "harvest", snapshot: moved, raw: {}, now: TODAY });
    expect(r.jobChange).toEqual({ from: "Mithril", to: "NewCo" });
    expect(db.tables.prospect_signals[0]).toMatchObject({ kind: "job_change", dedupe_key: "newco" });
    expect(db.tables.outreach_decisions[0]).toMatchObject({ status: "woken", woken_by: "job_change" });
    expect(db.tables.campaign_prospects[0].next_action_at).toBe(TODAY.toISOString());
  });

  it("a read without work history never wipes the stored one", async () => {
    const r = await saveProspectProfile({ workspaceId: "w1", prospectId: "p1", source: "unipile", snapshot: { headline: "x", location: null, about: null, positions: [] }, raw: {} });
    expect(r.saved).toBe(false);
    expect((db.tables.prospect_profiles[0].positions as Position[]).length).toBe(4);
  });

  it("the same employer is not a job change", async () => {
    const r = await saveProspectProfile({ workspaceId: "w1", prospectId: "p1", source: "harvest", snapshot: snapshotFromHarvest(harvestBlair), raw: {} });
    expect(r.jobChange).toBeNull();
    expect(db.tables.outreach_decisions[0].status).toBe("waiting");
  });

  it("wakes for an anniversary only when it comes before the revisit date", () => {
    const dec20 = new Date("2026-12-20T12:00:00Z");
    expect(anniversaryWakes("2024-01", "2027-06-01T00:00:00Z", dec20)).toEqual({ on: "2027-01-01", years: 3 });
    expect(anniversaryWakes("2024-01", "2026-12-28T00:00:00Z", dec20)).toBeNull(); // back before it anyway
    expect(anniversaryWakes("2024-01", null, TODAY)).toBeNull(); // 23 days away: too early
    expect(anniversaryWakes("2026-01", null, dec20)).toEqual({ on: "2027-01-01", years: 1 });
  });
});

describe("stored Unipile profiles", () => {
  it("re-read their work history from the saved response, so a parsing fix reaches old reads", async () => {
    const raw = { specifics: { experience: [
      { job_title: "Member of Technical Staff", company: { id: "100542114", name: "Mithril" }, started_on: "10/01/2026" },
      { job_title: "Software Engineer", company: { name: "TollBit" }, started_on: "05/01/2025", ended_on: "10/01/2026" },
    ] } };
    const stale = [{ title: "Member of Technical Staff", company: "Mithril", companyKey: "100542114", start: null, end: null, current: true, location: null, description: null }];
    db = createFakeDb({ prospect_profiles: [{ workspace_id: "w1", prospect_id: "p1", source: "unipile", headline: null, location: null, about: null, positions: stale, raw, read_at: TODAY.toISOString() }] });
    const row = await loadProfile("w1", "p1");
    expect(row?.positions.map((p) => [p.company, p.start, p.end])).toEqual([["Mithril", "2026-10", null], ["TollBit", "2025-05", "2026-10"]]);
    expect(row && "raw" in row).toBe(false);
    expect(profileFacts(row!.positions, TODAY).monthsInRole).toBe(2);
  });
});

describe("profile refresh", () => {
  const prospect = { id: "p1", provider_id: null, public_identifier: "blairgao", linkedin_url: "https://www.linkedin.com/in/blairgao/" };
  let calls: string[];

  beforeEach(() => {
    db = createFakeDb({ prospects: [{ id: "p1", workspace_id: "w1" }] });
    calls = [];
    __setHarvestFetch((async (url: string, init?: RequestInit) => {
      calls.push(`${url} ${(init?.headers as Record<string, string>)["X-API-Key"]}`);
      return new Response(JSON.stringify({ element: harvestBlair }), { status: 200 });
    }) as typeof fetch);
  });

  it("falls back to HarvestAPI when Unipile can't read, and keeps the raw JSON", async () => {
    envState.HARVEST_API_KEY = "hk-test";
    const row = await refreshProfile({ workspaceId: "w1", prospect, now: TODAY });
    expect(calls).toEqual(["https://api.harvest-api.com/linkedin/profile?url=https%3A%2F%2Fwww.linkedin.com%2Fin%2Fblairgao%2F hk-test"]);
    expect(row?.positions[0]).toMatchObject({ company: "Mithril", start: "2026-10" });
    expect(db.tables.prospect_profiles[0]).toMatchObject({ source: "harvest", raw: harvestBlair });
    // Fresh enough: no second paid read.
    await refreshProfile({ workspaceId: "w1", prospect, now: TODAY });
    expect(calls).toHaveLength(1);
  });

  it("without a HarvestAPI key nothing is read", async () => {
    delete envState.HARVEST_API_KEY;
    expect(await refreshProfile({ workspaceId: "w1", prospect, now: TODAY })).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
