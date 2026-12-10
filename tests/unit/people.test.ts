import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "mock" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { suppressEverywhere, unsuppressEverywhere, hasWrittenToUs } = await import("@/lib/people");
const { DRAFT_MODEL, __setOpenAIClient } = await import("@/lib/ai/drafter");
const { draftForStep } = await import("@/lib/campaigns/drafts");

const prospect = { id: "p1", workspace_id: "w1", person_id: "person1", first_name: "Riley", last_name: "K", company: "Acme", job_title: "SWE", headline: null, provider_id: "ACo1", public_identifier: "riley", linkedin_url: "https://www.linkedin.com/in/riley", email: null, do_not_contact: false };
const sibling = { ...prospect, id: "p2", workspace_id: "w2" }; // the same person in a client workspace

function seed(extra: Record<string, unknown[]> = {}) {
  db = createFakeDb({
    prospects: [{ ...prospect }, { ...sibling }],
    people: [{ id: "person1", company_id: "co1", suppressed: false }],
    campaigns: [{ id: "c1", workspace_id: "w1", name: "Andy intro", description: null, ai_brief: "Recruitcha.", email_account_id: null }],
    campaign_steps: [{ id: "s1", workspace_id: "w1", campaign_id: "c1", action: "message", body: "Pick the play.", ai_mode: "smart", track: "main", position: 0, delay_minutes: 0 }],
    campaign_prospects: [
      { id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", assigned_account_id: "a1", status: "in_progress" },
      { id: "cp2", workspace_id: "w2", campaign_id: "c2", prospect_id: "p2", assigned_account_id: "a2", status: "waiting_connection" },
    ],
    sending_jobs: [{ id: "j2", workspace_id: "w2", campaign_prospect_id: "cp2", status: "scheduled" }],
    conversations: [{ id: "conv2", workspace_id: "w2", prospect_id: "p2" }],
    reply_plans: [{ id: "rp2", conversation_id: "conv2", status: "scheduled" }],
    linkedin_accounts: [{ id: "a1", workspace_id: "w1", display_name: "Andy", headline: null }],
    workspace_settings: [{ workspace_id: "w1", ai_knowledge: "We recruit engineers." }],
    ...extra,
  });
}

describe("suppression across workspaces", () => {
  beforeEach(() => seed());

  it("stops open enrollments, scheduled sends and planned follow-ups in every workspace", async () => {
    const r = await suppressEverywhere({ workspaceId: "w1", prospectId: "p1", reason: "Asked to stop (linkedin reply)", except: ["cp1"] });
    expect(r).toEqual({ prospects: 2, enrollments: 1 });
    expect(db.tables.prospects[0]).toMatchObject({ do_not_contact: true, do_not_contact_reason: "Asked to stop (linkedin reply)" });
    expect(db.tables.campaign_prospects.find((c) => c.id === "cp2")).toMatchObject({ status: "skipped", last_error: "Do not contact (suppressed everywhere)" });
    expect(db.tables.campaign_prospects.find((c) => c.id === "cp1")!.status).toBe("in_progress"); // routed by the reply itself
    expect(db.tables.sending_jobs[0]).toMatchObject({ status: "cancelled", last_error: "prospect_suppressed" });
    expect(db.tables.reply_plans[0]).toMatchObject({ status: "cancelled", cancelled_by: "suppressed" });
  });

  it("can be undone everywhere", async () => {
    db.tables.prospects.forEach((p) => Object.assign(p, { do_not_contact: true }));
    db.tables.people[0].suppressed = true;
    await unsuppressEverywhere("p1");
    expect(db.tables.prospects.map((p) => p.do_not_contact)).toEqual([false, false]);
    expect(db.tables.people[0].suppressed).toBe(false);
  });

  it("knows whether they ever wrote to us, in any workspace", async () => {
    expect(await hasWrittenToUs("p1")).toBe(false);
    db.tables.messages = [{ id: "m1", conversation_id: "conv2", direction: "inbound", body: "Please stop messaging me." }];
    expect(await hasWrittenToUs("p1")).toBe(true);
  });
});

describe("RecruiterBrain's suppress play", () => {
  let output: Record<string, unknown>;
  beforeEach(() => {
    seed();
    envState.OPENAI_API_KEY = "sk-test";
    output = { play: "suppress", reason: 'They wrote "please stop messaging me".', revisit_after_days: null, subject: null, body: null, needs_review: false, review_reason: null };
    __setOpenAIClient({ responses: { parse: vi.fn(async (req: { tools?: unknown }) => ({ model: DRAFT_MODEL, status: "completed", output_parsed: req.tools ? { found: false, news: [] } : output, output: [] })) } } as never);
  });
  const run = () => draftForStep(db.tables.campaigns[0] as never, db.tables.campaign_steps[0] as never, db.tables.campaign_prospects[0] as never, db.tables.prospects[0] as never);

  it("suppresses everywhere when they asked to stop", async () => {
    db.tables.messages = [{ id: "m1", conversation_id: "conv2", direction: "inbound", body: "Please stop messaging me." }];
    expect(await run()).toBe("skipped");
    expect(db.tables.outreach_decisions[0]).toMatchObject({ play: "suppress", status: "skipped" });
    expect(db.tables.prospects[0].do_not_contact).toBe(true);
    expect(db.tables.campaign_prospects.map((c) => c.status)).toEqual(["skipped", "skipped"]);
    expect(db.tables.campaign_prospects[0].last_error).toMatch(/^Suppressed everywhere by RecruiterBrain/);
  });

  it("is only a skip here when they never wrote to us", async () => {
    expect(await run()).toBe("skipped");
    expect(db.tables.outreach_decisions[0]).toMatchObject({ play: "skip", status: "skipped" });
    expect(db.tables.outreach_decisions[0].reason).toMatch(/^Not suppressed \(they haven't written to us\)/);
    expect(db.tables.prospects[0].do_not_contact).toBe(false);
    expect(db.tables.campaign_prospects[1].status).toBe("waiting_connection");
  });
});
