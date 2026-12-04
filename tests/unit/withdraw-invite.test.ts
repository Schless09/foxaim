import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const unipile = {
  cancelInvitation: vi.fn(async () => {}),
  listSentInvitations: vi.fn(async () => ({ data: [] as unknown[] })),
};
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/engine/safety", () => ({ claimJob: async () => ({ ok: true, job_id: "w", usage_date: "2026-12-04" }) }));
vi.mock("@/lib/unipile", async (orig) => ({ ...(await orig<typeof import("@/lib/unipile")>()), getUnipile: () => unipile }));
const { executeJob } = await import("@/lib/engine/executor");

const withdrawJob = { id: "w", workspace_id: "ws", account_id: "acc", action: "withdraw_invite", status: "scheduled", campaign_id: "c1", campaign_prospect_id: "cp1", prospect_id: "p1", target_provider_id: "ACo1", attempts: 0, max_attempts: 3 };
const inviteJob = { id: "i", workspace_id: "ws", account_id: "acc", action: "connection_request", status: "succeeded", campaign_prospect_id: "cp1", result: { invitationId: "inv_123" }, completed_at: "2026-11-20T10:00:00Z" };

beforeEach(() => {
  vi.clearAllMocks();
  db = createFakeDb({
    sending_jobs: [{ ...withdrawJob }, { ...inviteJob }],
    linkedin_accounts: [{ id: "acc", workspace_id: "ws", unipile_account_id: "acc_u", display_name: "Gargi" }],
    workspace_settings: [{ workspace_id: "ws", test_mode: false }],
    prospects: [{ id: "p1", workspace_id: "ws", provider_id: "ACo1", public_identifier: "jane", do_not_contact: false }],
    campaign_prospects: [{ id: "cp1", campaign_id: "c1", status: "completed", track: "main", current_step: 1, connection_status: "pending", replied_at: null }],
    sending_logs: [],
  });
});

describe("withdrawing an invitation", () => {
  it("cancels the invitation the campaign sent and leaves the steps alone", async () => {
    expect((await executeJob("w")).outcome).toBe("succeeded");
    expect(unipile.cancelInvitation).toHaveBeenCalledWith("acc_u", "inv_123");
    expect(db.tables.sending_jobs[0].status).toBe("succeeded");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ connection_status: "not_connected", status: "completed", current_step: 1 });
  });

  it("finds the invitation among the sent ones when its id wasn't recorded", async () => {
    db.tables.sending_jobs[1].result = { alreadyInvited: true };
    unipile.listSentInvitations.mockResolvedValueOnce({ data: [{ type: "sent", id: "other", user: { id: "ACo9" } }, { type: "sent", id: "inv_9", user: { id: "ACo1" } }] });
    await executeJob("w");
    expect(unipile.cancelInvitation).toHaveBeenCalledWith("acc_u", "inv_9");
  });

  it("does nothing once they've accepted or replied", async () => {
    db.tables.campaign_prospects[0].connection_status = "connected";
    expect((await executeJob("w")).outcome).toBe("blocked");
    expect(unipile.cancelInvitation).not.toHaveBeenCalled();
    expect(db.tables.sending_jobs[0]).toMatchObject({ status: "cancelled", last_error: "Invitation accepted" });
  });

  it("goes ahead for do-not-contact prospects (it contacts no one)", async () => {
    db.tables.prospects[0].do_not_contact = true;
    await executeJob("w");
    expect(unipile.cancelInvitation).toHaveBeenCalled();
    expect(db.tables.campaign_prospects[0].status).toBe("completed");
  });
});
