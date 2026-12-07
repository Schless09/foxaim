import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import type { LinkedInAccount } from "@/lib/db/types";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/unipile", () => ({ getUnipile: () => ({}) }));

const { keepTrackedContacts } = await import("@/lib/sync/contact-scope");
const { recordNewConnection } = await import("@/lib/sync/connections");
const { ingestUnipileMessage } = await import("@/lib/sync/inbox");

const WS = "ws-1";
const junior = { id: "acc-j", workspace_id: WS, unipile_account_id: "u-j", public_identifier: "gargi-das", provider_id: "ACoGargi", contact_scope: "campaign_and_list" } as LinkedInAccount;
const senior = { ...junior, id: "acc-s", public_identifier: "andy", provider_id: "ACoAndy", contact_scope: "all" } as LinkedInAccount;

beforeEach(() => {
  db = createFakeDb({
    linkedin_accounts: [junior, senior],
    workspace_settings: [{ workspace_id: WS, test_mode: false }],
    prospects: [
      { id: "p-camp", workspace_id: WS, provider_id: "ACoCamp", public_identifier: "camp-person", deleted_at: null },
      { id: "p-other", workspace_id: WS, provider_id: "ACoOtherCamp", public_identifier: "other-camp", deleted_at: null },
    ],
    campaign_prospects: [
      { id: "cp-1", workspace_id: WS, campaign_id: "c1", prospect_id: "p-camp", assigned_account_id: "acc-j", status: "waiting_connection", connection_status: "pending", current_step: 0 },
      { id: "cp-2", workspace_id: WS, campaign_id: "c1", prospect_id: "p-other", assigned_account_id: "acc-s", status: "waiting_connection", connection_status: "pending", current_step: 0 },
    ],
    network_list: [
      { workspace_id: WS, public_identifier: "listed-friend", teammate_public_identifier: "gargi-das" },
      { workspace_id: WS, public_identifier: "andys-friend", teammate_public_identifier: "andy" },
    ],
    linkedin_relations: [],
    conversations: [],
    messages: [],
    connection_events: [],
    activities: [],
    notifications: [],
    inbox_events: [],
  });
});

describe("contact scope", () => {
  it("keeps only the account's campaign prospects and its own list people", async () => {
    const people = [
      { provider_id: "ACoCamp" },
      { provider_id: "ACoListed", public_identifier: "Listed-Friend" },
      { provider_id: "pub:listed-friend" },
      { provider_id: "ACoStranger", public_identifier: "junaid-khan" },
      { provider_id: "ACoAndysFriend", public_identifier: "andys-friend" },
      { provider_id: "ACoOtherCamp", public_identifier: "other-camp" },
    ];
    expect((await keepTrackedContacts(junior, people)).map((p) => p.provider_id)).toEqual(["ACoCamp", "ACoListed", "pub:listed-friend"]);
    expect(await keepTrackedContacts(senior, people)).toHaveLength(people.length);
  });

  it("records nothing when a restricted account connects with someone outside its campaigns and list", async () => {
    const r = await recordNewConnection({ account: junior, user: { id: "ACoStranger", public_identifier: "junaid-khan", display_name: "Junaid Khan" }, source: "webhook_relation", occurredAt: "2026-12-04T10:00:00Z" });
    expect(r.created).toBe(false);
    for (const t of ["linkedin_relations", "conversations", "connection_events", "activities", "notifications", "inbox_events"]) expect(db.tables[t]).toHaveLength(0);
  });

  it("never stores a restricted account's chat with someone outside its campaigns and list", async () => {
    const r = await ingestUnipileMessage(junior, { id: "m1", chat_id: "chat1", text: "hey", timestamp: "2026-12-04T10:00:00Z", is_sender: false, sender_id: "ACoStranger", sender: { id: "ACoStranger", public_identifier: "junaid-khan" } } as never);
    expect(r.stored).toBe(false);
    expect(db.tables.conversations).toHaveLength(0);
    expect(db.tables.messages).toHaveLength(0);
  });

  it("still stores a restricted account's chat with its campaign prospect", async () => {
    const r = await ingestUnipileMessage(junior, { id: "m2", chat_id: "chat2", text: "thanks!", timestamp: "2026-12-04T10:00:00Z", is_sender: false, sender_id: "ACoCamp", sender: { id: "ACoCamp", public_identifier: "camp-person" } } as never);
    expect(db.tables.conversations).toHaveLength(1);
    expect(r.conversation?.attendee_provider_id).toBe("ACoCamp");
  });
});
