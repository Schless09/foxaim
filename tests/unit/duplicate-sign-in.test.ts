import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
import { pickDuplicateSurvivor } from "@/lib/sync/accounts";

describe("duplicate LinkedIn sign-in", () => {
  it("keeps the existing Unipile login while it is running", () => {
    expect(pickDuplicateSurvivor("running")).toBe("existing");
  });

  it("switches to the new login when the existing one has stopped working", () => {
    for (const s of ["disconnected", "errored", "degraded", "partial", "pending"] as const) expect(pickDuplicateSurvivor(s)).toBe("new");
  });
});
