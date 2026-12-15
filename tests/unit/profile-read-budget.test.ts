import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import type { LinkedInAccount } from "@/lib/db/types";

let db: FakeDb;
let rpc: ReturnType<typeof vi.fn>;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
const getUserProfile = vi.fn();
vi.mock("@/lib/unipile", () => ({ getUnipile: () => ({ getUserProfile }) }));

const { checkPendingInvitations } = await import("@/lib/sync/connections");

const account = { id: "acc1", workspace_id: "ws-1", unipile_account_id: "u1" } as LinkedInAccount;
const old = "2026-12-01T00:00:00Z";
const pending = (id: string, ident: string | null) => ({
  id,
  assigned_account_id: "acc1",
  connection_status: "pending",
  invited_at: old,
  prospects: { provider_id: ident, public_identifier: null, first_name: "A", last_name: "B", avatar_url: null, linkedin_url: "u" },
});

function withBudget(granted: number) {
  rpc = vi.fn().mockResolvedValue({ data: granted, error: null });
  (db.client as unknown as { rpc: typeof rpc }).rpc = rpc;
}

beforeEach(() => {
  getUserProfile.mockReset();
  getUserProfile.mockResolvedValue({ id: "x", specifics: { network_distance: "SECOND_DEGREE", relation_request_status: "PENDING" } });
  db = createFakeDb({ campaign_prospects: [pending("cp1", "P1"), pending("cp2", "P2"), pending("cp3", null), pending("cp4", "P4")] });
});

describe("acceptance checks spend the account's daily action budget", () => {
  it("asks only for the profiles it can read, and reads no more than it was granted", async () => {
    withBudget(2);
    const r = await checkPendingInvitations(account, 8);
    expect(rpc).toHaveBeenCalledWith("engine_consume_profile_reads", { p_account_id: "acc1", p_wanted: 3 }); // cp3 has no profile id
    expect(getUserProfile.mock.calls.map((c) => c[1])).toEqual(["P1", "P2"]);
    expect(r).toEqual({ found: 0, reads: 2 });
  });

  it("reads nothing once the account has used its day", async () => {
    withBudget(0);
    expect(await checkPendingInvitations(account, 8)).toEqual({ found: 0, reads: 0 });
    expect(getUserProfile).not.toHaveBeenCalled();
  });

  it("doesn't touch the budget when nothing is pending", async () => {
    db = createFakeDb({ campaign_prospects: [] });
    withBudget(8);
    expect(await checkPendingInvitations(account, 8)).toEqual({ found: 0, reads: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("fails loudly instead of reading when the budget can't be checked", async () => {
    rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } });
    (db.client as unknown as { rpc: typeof rpc }).rpc = rpc;
    await expect(checkPendingInvitations(account, 8)).rejects.toThrow(/profile read budget failed/);
    expect(getUserProfile).not.toHaveBeenCalled();
  });
});

describe("hourly sync keeps LinkedIn reads inside sending hours", () => {
  const reconcileRelations = vi.fn();
  const checkPending = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/lib/sync/connections", () => ({ reconcileRelations, checkPendingInvitations: checkPending }));
    vi.doMock("@/lib/sync/accounts", () => ({ refreshAccountStatus: vi.fn() }));
    vi.doMock("@/lib/sync/email-accounts", () => ({ refreshEmailAccountStatus: vi.fn() }));
    reconcileRelations.mockReset().mockResolvedValue({ newCount: 0 });
    checkPending.mockReset().mockResolvedValue({ found: 0, reads: 3 });
    db = createFakeDb({
      linkedin_accounts: [{ id: "acc1", workspace_id: "ws-1", unipile_account_id: "u1", status: "running", is_locked: false, deleted_at: null, last_relations_sync_at: null }],
      workspace_settings: [{ workspace_id: "ws-1", test_mode: false, webhook_retention_days: 30 }],
      account_settings: [{ account_id: "acc1", timezone: "America/Los_Angeles", working_days: [1, 2, 3, 4, 5], window_start: "09:00:00", window_end: "17:30:00" }],
    });
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const runAt = async (iso: string) => {
    vi.setSystemTime(new Date(iso));
    const { runPeriodicSync } = await import("@/lib/sync/periodic");
    return runPeriodicSync();
  };

  it("checks during working hours", async () => {
    const s = await runAt("2026-12-07T18:00:00Z"); // Monday 10:00 Pacific
    expect(reconcileRelations).toHaveBeenCalledTimes(1);
    expect(checkPending).toHaveBeenCalledTimes(1);
    expect(s.profileReads).toBe(3);
  });

  it("skips at night", async () => {
    await runAt("2026-12-07T11:00:00Z"); // Monday 03:00 Pacific
    expect(reconcileRelations).not.toHaveBeenCalled();
    expect(checkPending).not.toHaveBeenCalled();
  });

  it("goes least recently read first and stops at its time budget", async () => {
    vi.setSystemTime(new Date("2026-12-07T18:00:00Z")); // Monday 10:00 Pacific
    db.tables.linkedin_accounts[0].pending_invites_checked_at = "2026-12-07T10:00:00Z";
    db.tables.linkedin_accounts.push({ ...db.tables.linkedin_accounts[0], id: "acc2", unipile_account_id: "u2", pending_invites_checked_at: "2026-12-06T10:00:00Z" });
    db.tables.account_settings.push({ ...db.tables.account_settings[0], account_id: "acc2" });
    const { runPeriodicSync } = await import("@/lib/sync/periodic");
    // The budget runs out after the first account.
    reconcileRelations.mockImplementation(async () => {
      vi.setSystemTime(new Date("2026-12-07T18:05:00Z"));
      return { newCount: 0 };
    });
    const s = await runPeriodicSync({ deadline: new Date("2026-12-07T18:03:00Z").getTime() });
    expect(reconcileRelations).toHaveBeenCalledTimes(1);
    expect(reconcileRelations.mock.calls[0][0]).toMatchObject({ id: "acc2" });
    expect(s).toMatchObject({ accounts: 1, deferred: 1 });
  });

  it("skips on days off", async () => {
    await runAt("2026-12-05T18:00:00Z"); // Saturday 10:00 Pacific
    expect(reconcileRelations).not.toHaveBeenCalled();
    expect(checkPending).not.toHaveBeenCalled();
  });
});
