import { describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

vi.mock("server-only", () => ({}));
let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
const { replyContextMissing } = await import("@/lib/campaigns/drafts");

const ws = "00000000-0000-0000-0000-0000000000a1";
const camp = "00000000-0000-0000-0000-0000000000c1";

describe("AI reply drafts need context", () => {
  it("blocks a campaign chat when the campaign has no AI context, even with workspace knowledge", async () => {
    db = createFakeDb({ campaigns: [{ id: camp, name: "Full-stack SWE", ai_brief: "  " }], workspace_settings: [{ workspace_id: ws, ai_knowledge: "We are a recruiting firm." }] });
    expect(await replyContextMissing(ws, camp)).toMatch(/Full-stack SWE/);
  });

  it("allows a campaign chat once the campaign has AI context", async () => {
    db = createFakeDb({ campaigns: [{ id: camp, name: "Full-stack SWE", ai_brief: "Senior full-stack role, remote, $180k" }], workspace_settings: [{ workspace_id: ws, ai_knowledge: "" }] });
    expect(await replyContextMissing(ws, camp)).toBeNull();
  });

  it("a chat outside any campaign needs workspace AI knowledge", async () => {
    db = createFakeDb({ campaigns: [], workspace_settings: [{ workspace_id: ws, ai_knowledge: "" }] });
    expect(await replyContextMissing(ws, null)).toMatch(/Settings/);
    db = createFakeDb({ campaigns: [], workspace_settings: [{ workspace_id: ws, ai_knowledge: "We place engineers at startups." }] });
    expect(await replyContextMissing(ws, null)).toBeNull();
  });
});
