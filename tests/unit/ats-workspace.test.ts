import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const doverCalls: { workspace: string; tool: string; args: Record<string, unknown> }[] = [];
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/dover/mcp", () => ({
  DoverNotConnected: class extends Error {},
  withDover: async (workspace: string, fn: (call: (tool: string, args: Record<string, unknown>) => Promise<unknown>) => unknown) =>
    fn(async (tool, args) => (doverCalls.push({ workspace, tool, args }), {})),
}));
const { atsWorkspaceFor, clientWorkspaceFor } = await import("@/lib/inbox/ats-workspace");
const { logReplyToDover } = await import("@/lib/inbox/dover-log");

const SDR = "ws-recruitcha";
const CLIENT = "ws-procense";
const NIRAT = "6c1e2b7a-0d3f-4a59-8c21-9e4b7f0a1d22";

beforeEach(() => {
  doverCalls.length = 0;
  db = createFakeDb({
    workspaces: [
      { id: SDR, company_id: "co1" },
      { id: CLIENT, company_id: "co1" },
      { id: "ws-other", company_id: "co2" },
    ],
    campaigns: [
      { id: "c-sdr", workspace_id: SDR, name: "Procense_Full-stack SWE", job_link: "https://jobs.dover.com/procense/0a99223c-091f-489d-96af-eb954027b1c0" },
      { id: NIRAT, workspace_id: CLIENT, name: "Nirat · Senior Full Stack Engineer" },
    ],
    campaign_steps: [{ id: "s1", campaign_id: "c-sdr", action: "handoff", subject: "FOXAIM", body: NIRAT }],
    campaign_prospects: [],
    dover_connections: [{ workspace_id: CLIENT }],
    conversations: [{ id: "conv1", workspace_id: SDR, channel: "linkedin", campaign_id: "c-sdr", prospect_id: "p1", account_id: "acc1", attendee_name: "Aayush Bhasin" }],
    prospects: [{ id: "p1", workspace_id: SDR, first_name: "Aayush", last_name: "Bhasin", linkedin_url: "https://www.linkedin.com/in/aayush" }],
    linkedin_accounts: [{ id: "acc1", workspace_id: SDR, display_name: "Shubhakshmi Swami" }],
    dover_candidate_syncs: [{ id: "d1", workspace_id: SDR, conversation_id: "conv1", candidate_id: "cand-1", status: "added" }],
    dover_reply_logs: [],
  });
});

describe("which workspace's ATS a conversation uses", () => {
  const conv = { workspace_id: SDR, campaign_id: "c-sdr" };
  it("is the client its campaign hands off to, for an SDR workspace", async () => {
    expect(await clientWorkspaceFor(conv)).toBe(CLIENT);
    expect(await atsWorkspaceFor(conv, async (w) => w === CLIENT)).toBe(CLIENT);
  });
  it("is the workspace's own when it has one", async () => {
    expect(await atsWorkspaceFor(conv, async () => true)).toBe(SDR);
  });
  it("is nobody's when neither is set up, or the target belongs to another company", async () => {
    expect(await atsWorkspaceFor(conv, async () => false)).toBeNull();
    db.tables.campaigns.find((c) => c.id === NIRAT)!.workspace_id = "ws-other";
    expect(await clientWorkspaceFor(conv)).toBeNull();
  });
  it("finds the campaign through the enrollment when the conversation has none", async () => {
    db.tables.campaign_prospects.push({ id: "cp1", workspace_id: SDR, prospect_id: "p1", assigned_account_id: "acc1", campaign_id: "c-sdr", created_at: "2026-12-09T00:00:00Z" });
    expect(await clientWorkspaceFor({ workspace_id: SDR, prospect_id: "p1", account_id: "acc1" })).toBe(CLIENT);
  });
});

describe("an SDR's answer to someone who replied", () => {
  it("is noted on their candidate in the client's Dover", async () => {
    await logReplyToDover({ conversationId: "conv1", direction: "outbound", messageKey: "m2", text: "Here's the JD and Andy's calendar", at: "2026-12-09T21:18:18Z" });
    expect(doverCalls).toHaveLength(1);
    expect(doverCalls[0]).toMatchObject({ workspace: CLIENT, tool: "add_candidate_note", args: { candidate_id: "cand-1" } });
    expect(String(doverCalls[0].args.content)).toContain("Here's the JD and Andy's calendar");
    expect(db.tables.dover_reply_logs[0]).toMatchObject({ workspace_id: SDR, conversation_id: "conv1", event_key: "outbound:m2", status: "logged" });
  });
});
