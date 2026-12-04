import { describe, expect, it, vi } from "vitest";
import { createFakeDb } from "../stubs/fake-supabase";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => { throw new Error("pass a db"); } }));
import { forgetAccountConnections } from "@/lib/sync/connections";

describe("removing an account", () => {
  it("drops only that account's connections and resets its import state", async () => {
    const db = createFakeDb({
      linkedin_relations: [
        { account_id: "gone", provider_id: "p1" },
        { account_id: "gone", provider_id: "p2" },
        { account_id: "kept", provider_id: "p1" },
      ],
      linkedin_accounts: [
        { id: "gone", relations_bootstrapped: true, last_relations_sync_at: "2026-12-04T00:00:00Z", relations_backfill_cursor: "c", relations_backfilled_at: "2026-12-04T00:00:00Z", relations_backfill_next_at: null },
        { id: "kept", relations_bootstrapped: true, last_relations_sync_at: "2026-12-04T00:00:00Z", relations_backfill_cursor: null, relations_backfilled_at: "2026-12-04T00:00:00Z", relations_backfill_next_at: null },
      ],
    });
    await forgetAccountConnections("gone", db.client);
    expect(db.tables.linkedin_relations).toEqual([{ account_id: "kept", provider_id: "p1" }]);
    expect(db.tables.linkedin_accounts.find((a) => a.id === "gone")).toMatchObject({ relations_bootstrapped: false, last_relations_sync_at: null, relations_backfill_cursor: null, relations_backfilled_at: null });
    expect(db.tables.linkedin_accounts.find((a) => a.id === "kept")).toMatchObject({ relations_bootstrapped: true });
  });
});
