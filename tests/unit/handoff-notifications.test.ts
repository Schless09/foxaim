import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/slack", () => ({ postToUniboxChannelDetailed: async () => ({ ok: true }), slackConfigured: () => false, slackInteractive: () => false }));
vi.mock("@/lib/env", () => ({ env: () => ({}), appUrl: (p: string) => p }));
const { decideHandoff } = await import("@/lib/handoffs");

const H = "5c9098ed-d7df-402f-85e0-f7a635c35c86";
beforeEach(() => {
  db = createFakeDb({
    handoffs: [{ id: H, workspace_id: "w1", status: "pending", campaign_prospect_id: "cp1", target_campaign_id: "x", key_env: "AIMFOX_API_KEY", profile_url: "u", prospects: { first_name: "Muayad", last_name: "Albazian" }, campaign_prospects: { replied_at: null } }],
    notifications: [
      { id: "n1", workspace_id: "w1", user_id: "a", kind: "handoff_pending", link: `/handoffs?h=${H}`, title: "Muayad Albazian is ready to hand off to Aimfox", read_at: null },
      { id: "n2", workspace_id: "w1", user_id: "b", kind: "handoff_pending", link: "/handoffs", title: "Muayad Albazian is ready to hand off to Aimfox", read_at: null },
      { id: "n3", workspace_id: "w1", user_id: "a", kind: "handoff_pending", link: "/handoffs", title: "Someone Else is ready to hand off to Aimfox", read_at: null },
    ],
  });
});

describe("deciding a hand-off", () => {
  it("clears its notification for everyone (new and older ones), and only its own", async () => {
    expect(await decideHandoff(H, "w1", "u1", "dismiss")).toMatchObject({ ok: true, status: "dismissed" });
    const read = Object.fromEntries(db.tables.notifications.map((n) => [n.id, Boolean(n.read_at)]));
    expect(read).toEqual({ n1: true, n2: true, n3: false });
    expect(db.tables.handoffs[0].status).toBe("dismissed");
  });
});
