import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const until = "2027-03-01T10:00:00.000Z";
const policy = {
  outreachRest: vi.fn(async () => ({ resting: true as boolean, unanswered: 3, days: 90, until })),
  restNote: (r: { until: string; unanswered: number }) => `Resting until ${r.until}: ${r.unanswered} unanswered`,
  headsUpLiveConversation: vi.fn(async () => false),
  liveConversationElsewhere: vi.fn(async () => null),
  liveNote: () => "",
};
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/people/policy", () => policy);
const claim = vi.fn(async () => ({ ok: false, reason: "pacing" }));
vi.mock("@/lib/engine/safety", () => ({ claimJob: claim }));
const { executeJob } = await import("@/lib/engine/executor");
const { withElsewhere } = await import("@/lib/campaigns/drafts");

const job = (o: Record<string, unknown> = {}) => ({ id: "j", workspace_id: "ws", account_id: "acc", action: "message", status: "scheduled", campaign_id: "c1", campaign_prospect_id: "cp1", prospect_id: "p1", is_owner_request: false, attempts: 0, max_attempts: 3, ...o });

beforeEach(() => {
  vi.clearAllMocks();
  db = createFakeDb({
    sending_jobs: [job()],
    campaign_prospects: [{ id: "cp1", campaign_id: "c1", status: "in_progress", next_action_at: null }],
  });
});

describe("outreach rest at send time", () => {
  it("holds a campaign message back until the rest ends, without claiming a send", async () => {
    expect(await executeJob("j")).toMatchObject({ outcome: "blocked", detail: "outreach_rest" });
    expect(claim).not.toHaveBeenCalled();
    expect(db.tables.sending_jobs[0]).toMatchObject({ status: "cancelled", last_error: "outreach_rest" });
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", next_action_at: until });
    expect(String(db.tables.campaign_prospects[0].last_error)).toContain("Resting until");
  });

  it("never holds back a person's own Unibox reply or an owner request", async () => {
    db.tables.sending_jobs[0] = job({ action: "manual_message", campaign_prospect_id: null });
    await executeJob("j");
    db.tables.sending_jobs[0] = job({ action: "connection_request", is_owner_request: true });
    await executeJob("j");
    expect(policy.outreachRest).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("goes ahead when they aren't resting", async () => {
    policy.outreachRest.mockResolvedValueOnce({ resting: false, unanswered: 1, days: 0, until: "" });
    await executeJob("j");
    expect(claim).toHaveBeenCalled();
    expect(db.tables.sending_jobs[0].status).toBe("scheduled");
  });
});

describe("a live conversation elsewhere on the draft", () => {
  it("leads the review note and keeps the model's own reason", () => {
    expect(withElsewhere("Check the name", "Andy is in an active conversation with this person (Recruitcha, they last wrote Dec 8, 2026)")).toBe(
      "Heads-up: Andy is in an active conversation with this person (Recruitcha, they last wrote Dec 8, 2026). Check the name",
    );
    expect(withElsewhere(null, null)).toBeNull();
    expect(withElsewhere("Check the name", null)).toBe("Check the name");
  });
});
