import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const screen = vi.fn();
const activities: { workspaceId: string; title: string }[] = [];
const notified: string[] = [];
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({
  recordActivity: async (a: { workspaceId: string; title: string }) => void activities.push(a),
  notifyWorkspace: async (ws: string) => void notified.push(ws),
  audit: async () => {},
}));
vi.mock("@/lib/ai/role-screen", () => ({ screenForRole: screen }));
const { wakePerson } = await import("@/lib/intel/wake");
const { runRoleMatches } = await import("@/lib/intel/role-wakes");

const now = new Date("2026-12-10T12:00:00.000Z");
const later = "2027-04-01T15:00:00.000Z";

beforeEach(() => {
  vi.clearAllMocks();
  activities.length = 0;
  notified.length = 0;
  db = createFakeDb({
    workspaces: [{ id: "ws-r", company_id: "co", name: "Recruitcha" }, { id: "ws-c", company_id: "co", name: "Procense" }],
    company_members: [{ company_id: "co", user_id: "andy", role: "owner" }],
    prospects: [
      { id: "p-r", workspace_id: "ws-r", person_id: "pe1", first_name: "Ana", job_title: "Staff Engineer", company: "Ramp", do_not_contact: false, deleted_at: null },
      { id: "p-c", workspace_id: "ws-c", person_id: "pe1", first_name: "Ana", job_title: "Staff Engineer", company: "Ramp", do_not_contact: false, deleted_at: null },
      { id: "p-x", workspace_id: "ws-c", person_id: "pe2", first_name: "Bo", job_title: "Account Executive", company: "Brex", do_not_contact: false, deleted_at: null },
    ],
    outreach_decisions: [
      { id: "d-r", workspace_id: "ws-r", prospect_id: "p-r", campaign_prospect_id: "cp-r", status: "waiting", created_at: "2026-11-01T00:00:00Z" },
      { id: "d-x", workspace_id: "ws-c", prospect_id: "p-x", campaign_prospect_id: "cp-x", status: "waiting", created_at: "2026-11-02T00:00:00Z" },
    ],
    campaign_prospects: [
      { id: "cp-r", campaign_id: "c-old", prospect_id: "p-r", status: "in_progress", next_action_at: later },
      { id: "cp-x", campaign_id: "c-old", prospect_id: "p-x", status: "in_progress", next_action_at: later },
    ],
    conversations: [{ id: "conv-c", workspace_id: "ws-c", prospect_id: "p-c" }, { id: "conv-r", workspace_id: "ws-r", prospect_id: "p-r" }],
    reply_plans: [
      { id: "plan-c", workspace_id: "ws-c", conversation_id: "conv-c", prospect_id: "p-c", status: "scheduled", next_at: later, created_at: "2026-11-05T00:00:00Z" },
      { id: "plan-r", workspace_id: "ws-r", conversation_id: "conv-r", prospect_id: "p-r", status: "scheduled", next_at: later, created_at: "2026-11-05T00:00:00Z" },
    ],
    prospect_signals: [],
    campaigns: [
      { id: "c-new", workspace_id: "ws-r", name: "Procense_Staff Engineer", description: null, ai_brief: null, status: "active", launched_at: "2026-12-09T00:00:00Z", brain_matched_at: null, deleted_at: null },
      { id: "c-old2", workspace_id: "ws-r", name: "Old", description: null, ai_brief: null, status: "active", launched_at: "2026-01-01T00:00:00Z", brain_matched_at: null, deleted_at: null },
    ],
    notifications: [],
  });
});

describe("event-driven waits", () => {
  it("an event wakes the person in every workspace: waiting steps and planned follow-ups", async () => {
    expect(await wakePerson("p-c", "job_change", { now })).toEqual({ decisions: 1, followUps: 2 });
    expect(db.tables.outreach_decisions[0]).toMatchObject({ status: "woken", woken_by: "job_change" });
    expect(db.tables.campaign_prospects[0].next_action_at).toBe(now.toISOString());
    expect(db.tables.reply_plans.map((p) => [p.next_at, p.woken_by])).toEqual([[now.toISOString(), "job_change"], [now.toISOString(), "job_change"]]);
  });

  it("when they write, the conversation they wrote in is left to the reply", async () => {
    expect(await wakePerson("p-c", "they_wrote", { now, skipConversationId: "conv-c" })).toEqual({ decisions: 1, followUps: 1 });
    expect(db.tables.reply_plans.find((p) => p.id === "plan-c")!.next_at).toBe(later);
  });

  it("a new role wakes matches in its own workspace; other workspaces' matches only reach company owners", async () => {
    screen.mockResolvedValueOnce([{ id: "p-r", why: "Staff engineer" }, { id: "p-x", why: "AE at a fintech" }]);
    expect(await runRoleMatches({ now })).toEqual({ campaigns: 1, matches: 2, woken: 2 });
    const offered = screen.mock.calls[0][0].candidates.map((c: { id: string }) => c.id);
    expect(offered).toEqual(["p-r", "p-x"]); // one per person, the campaign's own workspace first
    expect(db.tables.prospect_signals).toEqual([expect.objectContaining({ workspace_id: "ws-r", prospect_id: "p-r", kind: "matching_role", dedupe_key: "c-new" })]);
    expect(db.tables.outreach_decisions.find((d) => d.id === "d-x")!.status).toBe("waiting"); // nothing woken in Procense
    expect(activities.map((a) => a.workspaceId)).toEqual(["ws-r"]);
    expect(notified).toEqual(["ws-r"]);
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: "andy", kind: "matching_role", body: expect.stringContaining("Procense: Bo") })]);
    // Screened once; a campaign launched long ago is only marked.
    expect(db.tables.campaigns.every((c) => c.brain_matched_at)).toBe(true);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("a failed screen is tried again on the next run", async () => {
    screen.mockResolvedValueOnce(null);
    expect((await runRoleMatches({ now })).campaigns).toBe(0);
    expect(db.tables.campaigns.find((c) => c.id === "c-new")!.brain_matched_at).toBeNull();
  });
});
