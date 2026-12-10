import { beforeEach, describe, expect, it, vi } from "vitest";
import { crossedPendingCap, pendingInviteLevel, summarizePendingInvites } from "@/lib/accounts/pending-invites";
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
