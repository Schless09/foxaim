import { beforeEach, describe, expect, it, vi } from "vitest";
import { crossedPendingCap, dailyWithdrawTarget, pendingInviteLevel, pickStaleInvitations, summarizePendingInvites, withdrawalBudget } from "@/lib/accounts/pending-invites";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

const NOW = new Date("2026-12-10T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86400_000).toISOString();

describe("pending invitation summary", () => {
  it("counts sent invitations, the stale ones and the oldest date", () => {
    const s = summarizePendingInvites(
      [
        { type: "sent", created_at: daysAgo(1) },
        { type: "sent", created_at: daysAgo(20) },
        { type: "sent", created_at: daysAgo(30) },
        { type: "received", created_at: daysAgo(60) },
        { type: "sent", created_at: null },
      ],
      NOW,
    );
    expect(s).toEqual({ count: 4, stale: 2, oldestAt: daysAgo(30) });
  });

  it("is empty with no invitations", () => {
    expect(summarizePendingInvites([], NOW)).toEqual({ count: 0, stale: 0, oldestAt: null });
  });
});

describe("picking invitations to withdraw", () => {
  it("keeps sent invitations past the age, oldest first", () => {
    const picked = pickStaleInvitations(
      [
        { id: "a", type: "sent", created_at: daysAgo(15) },
        { id: "b", type: "sent", created_at: daysAgo(90) },
        { id: "c", type: "sent", created_at: daysAgo(3) },
        { id: "d", type: "received", created_at: daysAgo(60) },
        { id: "e", type: "sent", created_at: null },
        { id: "f", type: "sent", created_at: daysAgo(30) },
      ],
      14,
      NOW,
    );
    expect(picked.map((i) => i.id)).toEqual(["b", "f", "a"]);
  });

  it("varies each day's limit by up to 20%, the same all day", () => {
    const days = Array.from({ length: 60 }, (_, d) => dailyWithdrawTarget(100, "acc", new Date(NOW.getTime() + d * 86400_000)));
    expect(Math.min(...days)).toBeGreaterThanOrEqual(80);
    expect(Math.max(...days)).toBeLessThanOrEqual(120);
    expect(new Set(days).size).toBeGreaterThan(10);
    expect(dailyWithdrawTarget(100, "acc", new Date("2026-12-10T08:00:00Z"))).toBe(dailyWithdrawTarget(100, "acc", new Date("2026-12-10T20:00:00Z")));
    expect(dailyWithdrawTarget(2, "acc", NOW)).toBe(2);
  });

  it("budgets the daily limit less what's queued or done", () => {
    expect(withdrawalBudget(40, 0, 0)).toBe(40);
    expect(withdrawalBudget(40, 10, 25)).toBe(5);
    expect(withdrawalBudget(40, 30, 25)).toBe(0);
  });
});

describe("pending level against the cap", () => {
  it("warns from 80% and is over at the cap", () => {
    expect(pendingInviteLevel(null, 400)).toBe("unknown");
    expect(pendingInviteLevel(100, 400)).toBe("ok");
    expect(pendingInviteLevel(320, 400)).toBe("high");
    expect(pendingInviteLevel(400, 400)).toBe("over");
    expect(pendingInviteLevel(900, 0)).toBe("ok");
  });

  it("reports crossing the cap once", () => {
    expect(crossedPendingCap(390, 401, 400)).toBe(true);
    expect(crossedPendingCap(null, 401, 400)).toBe(true);
    expect(crossedPendingCap(401, 402, 400)).toBe(false);
    expect(crossedPendingCap(10, 500, 0)).toBe(false);
  });
});

let db: FakeDb;
const notify = vi.fn(async () => {});
const unipile = { listSentInvitations: vi.fn() };
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ notifyWorkspace: (...a: unknown[]) => notify(...(a as [])) }));
vi.mock("@/lib/unipile", async (orig) => ({ ...(await orig<typeof import("@/lib/unipile")>()), getUnipile: () => unipile }));
const { refreshPendingInvites, pendingInvitesDue } = await import("@/lib/sync/pending-invites");

const account = { id: "acc", workspace_id: "ws", unipile_account_id: "acc_u", display_name: "Arul", pending_invites_count: 390 };

beforeEach(() => {
  vi.clearAllMocks();
  db = createFakeDb({
    linkedin_accounts: [{ ...account }],
    account_settings: [{ account_id: "acc", workspace_id: "ws", max_pending_invites: 400 }],
  });
});

describe("refreshing an account's pending invitations", () => {
  it("pages through every sent invitation, saves the count and tells managers at the cap", async () => {
    const sent = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "sent", id: `inv_${i}`, created_at: daysAgo(i % 30) }));
    unipile.listSentInvitations.mockResolvedValueOnce({ data: sent(100) }).mockResolvedValueOnce({ data: sent(100) }).mockResolvedValueOnce({ data: sent(100) }).mockResolvedValueOnce({ data: sent(100) }).mockResolvedValueOnce({ data: sent(5) });
    const r = await refreshPendingInvites(account as never);
    expect(r.count).toBe(405);
    expect(unipile.listSentInvitations).toHaveBeenCalledTimes(5);
    expect(unipile.listSentInvitations).toHaveBeenLastCalledWith("acc_u", { offset: 400, limit: 100 });
    expect(db.tables.linkedin_accounts[0]).toMatchObject({ pending_invites_count: 405 });
    expect(db.tables.linkedin_accounts[0].pending_invites_checked_at).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("stays quiet under the cap", async () => {
    unipile.listSentInvitations.mockResolvedValueOnce({ data: [{ type: "sent", id: "a", created_at: daysAgo(2) }] });
    await refreshPendingInvites(account as never);
    expect(db.tables.linkedin_accounts[0]).toMatchObject({ pending_invites_count: 1, pending_invites_stale: 0 });
    expect(notify).not.toHaveBeenCalled();
  });

  it("is due every 6 to 8 hours", () => {
    const now = NOW.getTime();
    expect(pendingInvitesDue({ pending_invites_checked_at: null }, now, 0)).toBe(true);
    expect(pendingInvitesDue({ pending_invites_checked_at: new Date(now - 5 * 3600_000).toISOString() }, now, 0)).toBe(false);
    expect(pendingInvitesDue({ pending_invites_checked_at: new Date(now - 7 * 3600_000).toISOString() }, now, 0.9)).toBe(false);
    expect(pendingInvitesDue({ pending_invites_checked_at: new Date(now - 9 * 3600_000).toISOString() }, now, 1)).toBe(true);
  });
});

const { queueStaleWithdrawals, accountWithdrawKey } = await import("@/lib/sync/stale-withdrawals");

describe("auto-withdrawing old invitations", () => {
  const invites = [
    { object: "RelationRequest", type: "sent", id: "new", created_at: daysAgo(2), user: { id: "p_new" } },
    { object: "RelationRequest", type: "sent", id: "old1", created_at: daysAgo(100), user: { id: "p1" } },
    { object: "RelationRequest", type: "sent", id: "old2", created_at: daysAgo(40), user: { id: "p2" } },
    { object: "RelationRequest", type: "sent", id: "old3", created_at: daysAgo(25), user: { id: "p3" } },
  ] as never[];
  const on = (extra: Record<string, unknown> = {}) => {
    db.tables.account_settings[0] = { ...db.tables.account_settings[0], auto_withdraw_after_days: 21, daily_withdraw_limit: 2, ...extra };
  };

  it("does nothing while off", async () => {
    expect(await queueStaleWithdrawals(account as never, invites, NOW)).toBe(0);
    expect(db.tables.sending_jobs ?? []).toHaveLength(0);
  });

  it("queues the oldest past the age, up to the daily limit, spread over the next hours", async () => {
    on();
    expect(await queueStaleWithdrawals(account as never, invites, NOW, () => 0.5)).toBe(2);
    const jobs = db.tables.sending_jobs;
    expect(jobs.map((j) => j.invitation_id)).toEqual(["old1", "old2"]);
    expect(jobs[0]).toMatchObject({ action: "withdraw_invite", account_id: "acc", workspace_id: "ws", target_provider_id: "p1", idempotency_key: accountWithdrawKey("acc", "old1") });
    expect(Date.parse(jobs[0].scheduled_at as string)).toBeGreaterThan(NOW.getTime());
    expect(Date.parse(jobs[1].scheduled_at as string)).toBeGreaterThan(Date.parse(jobs[0].scheduled_at as string));
  });

  it("counts withdrawals queued or done in the last day against the limit", async () => {
    on({ daily_withdraw_limit: 4 });
    const target = dailyWithdrawTarget(4, "acc", NOW); // 3 to 5
    db.tables.sending_jobs = [
      { id: "j1", account_id: "acc", action: "withdraw_invite", campaign_prospect_id: null, status: "scheduled", idempotency_key: accountWithdrawKey("acc", "old1") },
      { id: "j2", account_id: "acc", action: "withdraw_invite", campaign_prospect_id: null, status: "succeeded", completed_at: daysAgo(0.5), idempotency_key: "x" },
      { id: "j3", account_id: "acc", action: "withdraw_invite", campaign_prospect_id: null, status: "succeeded", completed_at: daysAgo(3), idempotency_key: "y" },
    ];
    // 1 queued + 1 done today count; old1 is already queued, so old2 and old3 are left.
    const expected = Math.min(target - 2, 2);
    expect(await queueStaleWithdrawals(account as never, invites, NOW)).toBe(expected);
    expect(db.tables.sending_jobs.filter((j) => j.invitation_id).map((j) => j.invitation_id)).toEqual(["old2", "old3"].slice(0, expected));
  });

  it("puts a cancelled withdrawal back in the queue", async () => {
    on({ daily_withdraw_limit: 1 });
    db.tables.sending_jobs = [{ id: "j1", account_id: "acc", action: "withdraw_invite", campaign_prospect_id: null, status: "cancelled", last_error: "account_paused", idempotency_key: accountWithdrawKey("acc", "old1") }];
    expect(await queueStaleWithdrawals(account as never, invites, NOW)).toBe(1);
    expect(db.tables.sending_jobs).toHaveLength(1);
    expect(db.tables.sending_jobs[0]).toMatchObject({ status: "scheduled", last_error: null });
  });

  it("runs after each read of the account's invitations", async () => {
    on();
    unipile.listSentInvitations.mockResolvedValueOnce({ data: invites });
    await refreshPendingInvites(account as never);
    expect(db.tables.sending_jobs.map((j) => j.invitation_id)).toEqual(["old1", "old2"]);
  });
});
