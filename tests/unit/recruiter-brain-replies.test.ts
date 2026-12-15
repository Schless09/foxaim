import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "mock" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { buildReplyBrainInput, toReplyBrainDecision, RECRUITER_BRAIN_REPLY_PROMPT, NEXT_MAX_DAYS } = await import("@/lib/ai/recruiter-brain");
const { DRAFT_MODEL, __setOpenAIClient } = await import("@/lib/ai/drafter");
const { recruiterBrainOnReply, runDueReplyFollowUps, runQuietConnections, rerunReplyBrain, updateReplyFollowUp } = await import("@/lib/campaigns/recruiter-brain-replies");

const base = { kind: "reply" as const, channel: "linkedin" as const, instructions: "Answer.", sender: { name: "Drew Ryan" }, prospect: { name: "Aizhanyl A." }, history: [], today: "2026-12-10" };
const out = (o: Record<string, unknown> = {}) => ({ reply_play: "check_in", reason: "Happy at Deltastream, wants to stay in touch.", subject: null, body: "Thanks Aizhanyl, totally get it. Glad we're connected, let's keep in touch!", needs_review: false, review_reason: null, next_play: "check_in", next_after_days: 180, next_reason: "Check in near her 2-year mark at Deltastream.", ...o });

describe("RecruiterBrain reply decisions", () => {
  it("makes two decisions: respond now and a future action", () => {
    const d = toReplyBrainDecision(out() as never, base, "m")!;
    expect(d).toMatchObject({ play: "check_in", next: { play: "check_in", afterDays: 180, reason: "Check in near her 2-year mark at Deltastream." } });
    expect(d.draft?.body).toContain("keep in touch");
  });
  it("keeps the future action within bounds, and none means nothing planned", () => {
    expect(toReplyBrainDecision(out({ next_after_days: 5000 }) as never, base, "m")!.next!.afterDays).toBe(NEXT_MAX_DAYS);
    expect(toReplyBrainDecision(out({ next_after_days: 0 }) as never, base, "m")!.next!.afterDays).toBe(2);
    expect(toReplyBrainDecision(out({ next_play: "none", next_after_days: null }) as never, base, "m")!.next).toBeNull();
  });
  it("no reply now can still plan a future action", () => {
    const d = toReplyBrainDecision(out({ reply_play: "none", body: null }) as never, base, "m")!;
    expect(d).toMatchObject({ play: "none", draft: null, next: { play: "check_in" } });
  });
  it("without the offer, only warm no-ask plays", () => {
    const d = toReplyBrainDecision(out({ reply_play: "pitch", next_play: "referral_ask" }) as never, { ...base, noOffer: true }, "m")!;
    expect(d.play).toBe("check_in");
    expect(d.next!.play).toBe("check_in");
  });
  it("a message play without a message is a failure", () => {
    expect(toReplyBrainDecision(out({ body: "  " }) as never, base, "m")).toBeNull();
  });
  it("tells the model about a follow-up coming due and the date they gave", () => {
    const text = buildReplyBrainInput({ ...base, kind: "message", trigger: { kind: "follow_up", play: "pitch", reason: "Said to come back in Q2.", plannedOn: "2026-12-10" }, followUpOn: "2027-04-01" });
    expect(text).toContain("<planned_follow_up>");
    expect(text).toContain("On 2026-12-10 you planned to pitch today: Said to come back in Q2.");
    expect(text).toContain("on or after 2027-04-01");
    expect(RECRUITER_BRAIN_REPLY_PROMPT).toMatch(/You are RecruiterBrain/);
  });
});

describe("RecruiterBrain on a LinkedIn reply", () => {
  const conv = { id: "conv1", workspace_id: "w1", channel: "linkedin", account_id: "a1", campaign_id: "c1", status: "needs_reply" };
  const prospect = { id: "p1", workspace_id: "w1", first_name: "Aizhanyl", last_name: "A.", company: "DeltaStream", job_title: "SWE", headline: null, provider_id: "ACo1", public_identifier: "aizhanyl", linkedin_url: null, email: null, do_not_contact: false };
  let parse: ReturnType<typeof vi.fn>;
  let output: Record<string, unknown>;
  const reply = () => recruiterBrainOnReply({ workspaceId: "w1", conversationId: "conv1", prospectId: "p1", classificationId: "rc1", intent: "not_interested", summary: "Happy in role, wants to stay connected.", followUpOn: null, at: "2026-12-10T16:16:00Z" });

  beforeEach(() => {
    envState.OPENAI_API_KEY = "sk-test";
    db = createFakeDb({
      conversations: [{ ...conv }],
      prospects: [prospect],
      campaigns: [{ id: "c1", workspace_id: "w1", name: "Andy intro", description: null, ai_brief: "Recruitcha: embedded recruiting partner for AI startups." }],
      linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Drew Ryan", headline: null }],
      workspace_settings: [{ workspace_id: "w1", ai_knowledge: "We recruit engineers." }],
      messages: [
        { id: "m1", conversation_id: "conv1", direction: "outbound", body: "Hey Aizhanyl, wanted to introduce myself.", sent_at: "2026-12-09T16:11:00Z" },
        { id: "m2", conversation_id: "conv1", direction: "inbound", body: "Thanks! Not looking, but would love to stay connected.", sent_at: "2026-12-09T16:16:00Z" },
      ],
    });
    output = out();
    parse = vi.fn(async () => ({ model: DRAFT_MODEL, status: "completed", output_parsed: output, output: [] }));
    __setOpenAIClient({ responses: { parse } } as never);
  });

  it("drafts the reply for review and schedules the future action", async () => {
    expect(await reply()).toBe("drafted");
    const req = parse.mock.calls[0][0] as { input: string; instructions: string };
    expect(req.instructions).toMatch(/You are RecruiterBrain/);
    expect(req.input).toContain("Not looking, but would love to stay connected.");
    expect(req.input).toContain('classified as "not_interested"');
    const plan = db.tables.reply_plans[0];
    expect(plan).toMatchObject({ trigger: "reply", now_play: "check_in", next_play: "check_in", status: "scheduled", reply_classification_id: "rc1" });
    expect(Date.parse(plan.next_at as string) - Date.now()).toBeGreaterThan(179 * 86400_000);
    expect(db.tables.ai_drafts[0]).toMatchObject({ source: "reply", status: "pending", play: "check_in", reply_plan_id: plan.id, conversation_id: "conv1" });
    expect(plan.draft_id).toBe(db.tables.ai_drafts[0].id);
    expect(db.tables.sending_jobs ?? []).toHaveLength(0); // never sent without review
    expect(db.tables.inbox_events[0]).toMatchObject({ kind: "recruiter_brain", detail: { play: "check_in", next_play: "check_in" } });
  });

  it("a new reply cancels the plan and RecruiterBrain decides again", async () => {
    await reply();
    output = out({ reply_play: "pitch", body: "Great to hear! Want to grab 15 minutes?", next_play: "check_in", next_after_days: 5 });
    await recruiterBrainOnReply({ workspaceId: "w1", conversationId: "conv1", prospectId: "p1", classificationId: "rc2", intent: "interested", summary: "Actually curious.", followUpOn: null, at: "2026-12-11T10:00:00Z" });
    expect(db.tables.reply_plans.map((p) => [p.status, p.cancelled_by ?? null])).toEqual([["cancelled", "new_reply"], ["scheduled", null]]);
    expect(db.tables.ai_drafts.map((d) => d.status)).toEqual(["superseded", "pending"]);
  });

  it("unsubscribe and out-of-office: no decision, and the old plan is cancelled", async () => {
    await reply();
    expect(await recruiterBrainOnReply({ workspaceId: "w1", conversationId: "conv1", prospectId: "p1", classificationId: "rc2", intent: "unsubscribe", summary: null, followUpOn: null, at: "2026-12-11T10:00:00Z" })).toBe("skipped");
    expect(db.tables.reply_plans[0].status).toBe("cancelled");
    expect(db.tables.reply_plans).toHaveLength(1);
  });

  it("never decides for a do-not-contact prospect", async () => {
    db.tables.prospects[0].do_not_contact = true;
    expect(await reply()).toBe("skipped");
    expect(parse).not.toHaveBeenCalled();
  });

  it("the future action fires on its date: a follow-up draft lands in the Unibox", async () => {
    await reply();
    db.tables.ai_drafts[0].status = "sent";
    db.tables.conversations[0].status = "open";
    expect((await runDueReplyFollowUps({ now: new Date() })).due).toBe(0); // not due yet

    output = out({ body: "Hi Aizhanyl, hope things are going well at DeltaStream!", next_play: "none", next_after_days: null });
    const r = await runDueReplyFollowUps({ now: new Date(Date.now() + 200 * 86400_000) });
    expect(r).toMatchObject({ due: 1, drafted: 1 });
    const req = parse.mock.calls[1][0] as { input: string };
    expect(req.input).toContain("<planned_follow_up>");
    expect(req.input).toContain("Task: Write the next LinkedIn message");
    expect(db.tables.reply_plans.map((p) => [p.trigger, p.status])).toEqual([["reply", "fired"], ["follow_up", "done"]]);
    expect(db.tables.ai_drafts[1]).toMatchObject({ status: "pending", reply_plan_id: db.tables.reply_plans[1].id });
    expect(db.tables.conversations[0]).toMatchObject({ status: "needs_reply", draft_body: "Hi Aizhanyl, hope things are going well at DeltaStream!" });
  });

  it("a failed follow-up is tried again the next day", async () => {
    await reply();
    parse.mockImplementation(async () => { throw new Error("boom"); });
    const later = new Date(Date.now() + 200 * 86400_000);
    expect(await runDueReplyFollowUps({ now: later })).toMatchObject({ due: 1, failed: 1 });
    expect(db.tables.reply_plans[0]).toMatchObject({ status: "scheduled", next_at: new Date(later.getTime() + 86400_000).toISOString() });
  });

  it("a person can change the play, move the date, or clear it", async () => {
    await reply();
    output = out({ reply_play: "referral_ask", body: "Totally get it! Anyone you'd recommend I talk to?" });
    expect(await rerunReplyBrain({ planId: db.tables.reply_plans[0].id as string, play: "referral_ask", draftId: db.tables.ai_drafts[0].id as string, userId: "u1" })).toBe("drafted");
    expect(db.tables.reply_plans.map((p) => p.status)).toEqual(["replaced", "scheduled"]);
    expect(db.tables.reply_plans[1]).toMatchObject({ now_play: "referral_ask", forced: true });
    expect((parse.mock.calls[1][0] as { input: string }).input).toContain('The sender chose to respond with "referral_ask"');

    expect(await updateReplyFollowUp({ workspaceId: "w1", conversationId: "conv1", on: "2027-09-01" })).toBe(true);
    expect(db.tables.reply_plans[1].next_at).toBe("2027-09-01T15:00:00.000Z");
    await expect(updateReplyFollowUp({ workspaceId: "w1", conversationId: "conv1", on: "2020-01-01" })).rejects.toThrow(/future/);
    expect(await updateReplyFollowUp({ workspaceId: "w1", conversationId: "conv1", on: null })).toBe(true);
    expect(db.tables.reply_plans[1]).toMatchObject({ status: "cancelled", cancelled_by: "person" });
  });

  it("without campaign context or knowledge, it only answers warmly", async () => {
    db.tables.campaigns[0].ai_brief = null;
    output = out({ reply_play: "pitch", body: "Want to hear about a role?" });
    await reply();
    expect(db.tables.reply_plans[0].now_play).toBe("check_in");
    expect((parse.mock.calls[0][0] as { input: string }).input).toContain("<no_offer>");
  });
});

describe("RecruiterBrain on quiet connections", () => {
  const day = 86400_000;
  const ago = (d: number) => new Date(Date.now() - d * day).toISOString();
  const prospect = { id: "p1", workspace_id: "w1", first_name: "Naga", last_name: "A.", company: "Tinder", job_title: "Data Engineer", headline: null, provider_id: "ACo1", public_identifier: "naga", linkedin_url: null, email: null, do_not_contact: false };
  let parse: ReturnType<typeof vi.fn>;
  let output: Record<string, unknown>;

  beforeEach(() => {
    envState.OPENAI_API_KEY = "sk-test";
    db = createFakeDb({
      conversations: [{ id: "conv1", workspace_id: "w1", channel: "linkedin", account_id: "a1", campaign_id: "c1", prospect_id: "p1", status: "open", last_message_at: ago(8), last_message_direction: "outbound", new_connection_at: ago(10) }],
      prospects: [prospect],
      campaigns: [{ id: "c1", workspace_id: "w1", name: "HealthLeap", description: null, ai_brief: "Senior data engineer at HealthLeap." }],
      campaign_prospects: [{ id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", status: "completed" }],
      linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Andy Schuessler", headline: null }],
      workspace_settings: [{ workspace_id: "w1", ai_knowledge: "We recruit engineers." }],
      messages: [{ id: "m1", conversation_id: "conv1", direction: "outbound", body: "Hey Naga, thought you could be a fit.", sent_at: ago(8), status: "sent" }],
    });
    output = { reply_play: "qualify", reason: "Accepted, never answered; fit looks strong.", subject: null, body: "Hi Naga, curious what you'd want in a next role?", needs_review: false, review_reason: null, next_play: "check_in", next_after_days: 120, next_reason: "Try again near her 2-year mark." };
    parse = vi.fn(async () => ({ model: DRAFT_MODEL, status: "completed", output_parsed: output, output: [] }));
    __setOpenAIClient({ responses: { parse } } as never);
  });

  it("drafts a nudge for review, surfaces it, and plans the next try", async () => {
    expect(await runQuietConnections()).toMatchObject({ candidates: 1, drafted: 1 });
    const req = parse.mock.calls[0][0] as { input: string };
    expect(req.input).toContain("<quiet_connection>");
    expect(req.input).toContain("The sender has sent 1 message");
    expect(db.tables.reply_plans[0]).toMatchObject({ trigger: "quiet", now_play: "qualify", next_play: "check_in", status: "scheduled" });
    expect(db.tables.ai_drafts[0]).toMatchObject({ status: "pending", play: "qualify" });
    expect(db.tables.conversations[0]).toMatchObject({ status: "needs_reply" });
    expect(db.tables.sending_jobs ?? []).toHaveLength(0);
    expect(db.tables.inbox_events[0]).toMatchObject({ detail: { trigger: "quiet", sent_count: 1 } });
    // Each silence is looked at once.
    expect((await runQuietConnections()).candidates).toBe(0);
  });

  it("a decision of nothing isn't asked again until we write again", async () => {
    output = { ...output, reply_play: "none", body: null, next_play: "none", next_after_days: null, next_reason: null };
    expect(await runQuietConnections()).toMatchObject({ candidates: 1, nothing: 1 });
    expect(db.tables.ai_drafts ?? []).toHaveLength(0);
    expect((await runQuietConnections()).candidates).toBe(0);
  });

  it("skips anyone who wrote, whose campaign is still running, too fresh or too old a silence", async () => {
    db.tables.messages.push({ id: "m2", conversation_id: "conv1", direction: "inbound", body: "Thanks", sent_at: ago(7.5) });
    expect((await runQuietConnections()).candidates).toBe(0);
    db.tables.messages.pop();
    db.tables.campaign_prospects[0].status = "in_progress";
    expect((await runQuietConnections()).candidates).toBe(0);
    db.tables.campaign_prospects[0].status = "completed";
    db.tables.conversations[0].last_message_at = ago(3);
    expect((await runQuietConnections()).candidates).toBe(0);
    db.tables.conversations[0].last_message_at = ago(90);
    expect((await runQuietConnections()).candidates).toBe(0);
    expect(parse).not.toHaveBeenCalled();
  });

  it("never re-engages someone who hasn't spoken yet", () => {
    const d = toReplyBrainDecision({ ...output, reply_play: "reengage" } as never, { ...base, kind: "message", trigger: { kind: "quiet", sentCount: 1, lastSentOn: "2026-12-14", connectedOn: "2026-12-15" } }, "m")!;
    expect(d.play).toBe("check_in");
  });
});
