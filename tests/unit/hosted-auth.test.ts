import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const { unipile, audit, recordActivity } = vi.hoisted(() => ({
  unipile: {
    getAccount: vi.fn(),
    getUserProfile: vi.fn(),
    getInmailCredits: vi.fn(),
    deleteAccount: vi.fn(),
  },
  audit: vi.fn(),
  recordActivity: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/unipile", () => ({
  getUnipile: () => unipile,
  UnipileError: class extends Error {
    constructor(public status = 500) { super("unipile"); }
    get isNotFound() { return this.status === 404; }
  },
}));
vi.mock("@/lib/audit", () => ({ audit, recordActivity, notifyWorkspace: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/env", () => ({ appUrl: (p: string) => `https://app.test${p}` }));

import { completeHostedAuth, deleteUnipileAccount, sha256 } from "@/lib/sync/accounts";

const WS = "ws-1";
const MEMBER = "ACoAAMember";
const STATE = "state-abc";

function seed(accounts: Record<string, unknown>[]) {
  db = createFakeDb({
    unipile_auth_sessions: [
      { id: "sess-1", workspace_id: WS, user_id: "user-1", state_hash: sha256(STATE), kind: "create", status: "pending", channel: "linkedin", expires_at: new Date(Date.now() + 600_000).toISOString(), connect_link_id: null },
    ],
    linkedin_accounts: accounts,
  });
}

const account = (over: Record<string, unknown>) => ({ workspace_id: WS, status: "running", deleted_at: null, display_name: "Anjali", created_at: "2026-12-04T17:17:00Z", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  unipile.getAccount.mockImplementation(async (id: string) => ({ object: "Account", id, status: "running", provider: "LINKEDIN", user_id: MEMBER, name: "Anjali" }));
  unipile.getUserProfile.mockResolvedValue({ id: MEMBER, public_identifier: "anjali", display_name: "Anjali" });
  unipile.getInmailCredits.mockResolvedValue({});
  unipile.deleteAccount.mockResolvedValue(undefined);
});

describe("completeHostedAuth for a member who is already connected", () => {
  it("keeps the existing account and its login while that login is running, and deletes the new one", async () => {
    seed([account({ id: "row-old", unipile_account_id: "acc_old", provider_id: MEMBER, status: "running" })]);

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true, accountId: "row-old", duplicate: true });
    expect(db.tables.linkedin_accounts).toHaveLength(1);
    expect(db.tables.linkedin_accounts[0]).toMatchObject({ id: "row-old", unipile_account_id: "acc_old" });
    expect(unipile.deleteAccount).toHaveBeenCalledWith("acc_new");
    expect(db.tables.unipile_auth_sessions[0]).toMatchObject({ status: "completed", unipile_account_id: "acc_new" });
  });

  it("moves the existing account onto the new login when the old one stopped working", async () => {
    seed([account({ id: "row-old", unipile_account_id: "acc_old", provider_id: MEMBER, status: "disconnected" })]);

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true, accountId: "row-old", duplicate: true });
    expect(db.tables.linkedin_accounts).toHaveLength(1);
    expect(db.tables.linkedin_accounts[0]).toMatchObject({ id: "row-old", unipile_account_id: "acc_new", status: "running", deleted_at: null });
    expect(unipile.deleteAccount).toHaveBeenCalledWith("acc_old");
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "linkedin_account.reconnected", entityId: "row-old", metadata: { kept_unipile_account_id: "acc_new", deleted_unipile_account_id: "acc_old" } }),
    );
  });

  it("still succeeds when the other Unipile account can't be deleted", async () => {
    seed([account({ id: "row-old", unipile_account_id: "acc_old", provider_id: MEMBER, status: "disconnected" })]);
    unipile.deleteAccount.mockRejectedValue(new Error("404"));

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true, accountId: "row-old" });
    expect(db.tables.linkedin_accounts[0].unipile_account_id).toBe("acc_new");
  });

  it("falls back to the account's user_id when the profile can't be read", async () => {
    seed([account({ id: "row-old", unipile_account_id: "acc_old", provider_id: MEMBER })]);
    unipile.getUserProfile.mockRejectedValue(new Error("rate limited"));

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true, accountId: "row-old", duplicate: true });
    expect(db.tables.linkedin_accounts).toHaveLength(1);
  });

  it("adds a new account for a different member", async () => {
    seed([account({ id: "row-other", unipile_account_id: "acc_other", provider_id: "ACoAAOther" })]);

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.accountId).not.toBe("row-other");
    expect(db.tables.linkedin_accounts).toHaveLength(2);
    expect(unipile.deleteAccount).not.toHaveBeenCalled();
  });

  it("brings back a removed account for the same member instead of adding a new one", async () => {
    seed([
      account({ id: "row-removed-old", unipile_account_id: "acc_removed_old", provider_id: MEMBER, deleted_at: "2026-11-01T00:00:00Z", status: "removed" }),
      account({ id: "row-removed", unipile_account_id: "acc_removed", provider_id: MEMBER, deleted_at: "2026-12-01T00:00:00Z", status: "removed" }),
    ]);

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true, accountId: "row-removed" });
    expect(db.tables.linkedin_accounts).toHaveLength(2);
    expect(db.tables.linkedin_accounts.find((a) => a.id === "row-removed")).toMatchObject({ unipile_account_id: "acc_new", status: "running", deleted_at: null });
    expect(unipile.deleteAccount).not.toHaveBeenCalled();
  });

  it("ignores accounts in other workspaces", async () => {
    seed([account({ id: "row-elsewhere", workspace_id: "ws-2", unipile_account_id: "acc_elsewhere", provider_id: MEMBER })]);

    const r = await completeHostedAuth({ state: STATE, unipileAccountId: "acc_new" });

    expect(r).toMatchObject({ ok: true });
    expect(db.tables.linkedin_accounts).toHaveLength(2);
    expect(db.tables.linkedin_accounts.find((a) => a.id === "row-elsewhere")?.unipile_account_id).toBe("acc_elsewhere");
    expect(unipile.deleteAccount).not.toHaveBeenCalled();
  });
});

describe("deleteUnipileAccount", () => {
  it("reports success, and treats an account Unipile no longer has as deleted", async () => {
    const { UnipileError } = await import("@/lib/unipile");
    expect(await deleteUnipileAccount("acc_1")).toBe(true);
    unipile.deleteAccount.mockRejectedValueOnce(new (UnipileError as unknown as new (s: number) => Error)(404));
    expect(await deleteUnipileAccount("acc_1")).toBe(true);
  });

  it("returns false on other failures instead of throwing", async () => {
    unipile.deleteAccount.mockRejectedValueOnce(new Error("network"));
    expect(await deleteUnipileAccount("acc_1")).toBe(false);
  });
});
