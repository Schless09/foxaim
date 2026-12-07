import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const getUserChat = vi.fn();
const listMessages = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/unipile", () => ({ getUnipile: () => ({ getUserChat, listMessages }) }));
vi.mock("@/lib/audit", () => ({ notifyWorkspace: vi.fn(), recordActivity: vi.fn() }));
vi.mock("@/lib/campaigns/reply-intake", () => ({ processProspectReply: vi.fn() }));

const { loadChatHistory } = await import("@/lib/sync/inbox");

const WS = "ws-1";
const conv = (over: Record<string, unknown> = {}) => ({
  id: "c1", workspace_id: WS, account_id: "acc1", unipile_chat_id: null, history_loaded_at: null, attendee_provider_id: "ACoMay",
  last_message_at: null, last_activity_at: "2026-12-03T23:00:00Z", new_connection_at: null, unread_count: 0, status: "open", ...over,
});

beforeEach(() => {
  getUserChat.mockReset();
  listMessages.mockReset();
  db = createFakeDb({
    conversations: [conv()],
    linkedin_accounts: [{ id: "acc1", workspace_id: WS, unipile_account_id: "u1", provider_id: "ACoAndy" }],
    workspace_settings: [{ workspace_id: WS, test_mode: false }],
    messages: [],
  });
});

describe("earlier LinkedIn messages", () => {
  it("finds the existing chat and stores its messages quietly, once", async () => {
    getUserChat.mockResolvedValue({ data: [{ chat_id: "empty" }, { chat_id: "chat1", has_history: true }] });
    listMessages.mockResolvedValue({
      data: [
        { id: "m2", chat_id: "chat1", text: "Hi Mei, thanks for adding me", timestamp: "2018-01-17T18:24:00Z", is_sender: true },
        { id: "m1", chat_id: "chat1", text: "Hello!", timestamp: "2018-01-10T10:00:00Z", sender_id: "ACoMay" },
        { id: "e1", chat_id: "chat1", text: "", timestamp: "2018-01-09T10:00:00Z", is_event: true },
      ],
      next_cursor: null,
    });
    expect(await loadChatHistory("c1")).toEqual({ loaded: 2, found: true });
    expect(getUserChat).toHaveBeenCalledWith("u1", "ACoMay");
    expect(listMessages).toHaveBeenCalledWith("u1", "chat1", { cursor: undefined, limit: 50 });
    expect(db.tables.messages.map((m) => [m.unipile_message_id, m.direction])).toEqual([["m2", "outbound"], ["m1", "inbound"]]);
    const c = db.tables.conversations[0];
    expect(c).toMatchObject({ unipile_chat_id: "chat1", last_message_at: "2018-01-17T18:24:00Z", last_message_direction: "outbound", unread_count: 0, status: "open" });
    // Opened today, but its real latest activity is the 2018 message: it sorts there.
    expect(c.last_activity_at).toBe("2018-01-17T18:24:00.000Z");
    expect(c.history_loaded_at).toBeTruthy();

    expect(await loadChatHistory("c1")).toMatchObject({ skipped: "already loaded" });
    expect(getUserChat).toHaveBeenCalledTimes(1);
  });

  it("records the lookup when there is no earlier chat, and releases it on an error", async () => {
    getUserChat.mockResolvedValue({ data: [] });
    expect(await loadChatHistory("c1")).toEqual({ loaded: 0, found: false });
    expect(db.tables.conversations[0].history_loaded_at).toBeTruthy();

    db.tables.conversations[0].history_loaded_at = null;
    getUserChat.mockRejectedValue(new Error("429"));
    await expect(loadChatHistory("c1")).rejects.toThrow("429");
    expect(db.tables.conversations[0].history_loaded_at).toBeNull();
  });

  it("makes no LinkedIn call in test mode", async () => {
    db.tables.workspace_settings[0].test_mode = true;
    expect(await loadChatHistory("c1")).toMatchObject({ skipped: "test mode" });
    expect(getUserChat).not.toHaveBeenCalled();
  });
});

describe("placeholder people from the network list", () => {
  it("swaps the placeholder for the real LinkedIn id before looking up the chat", async () => {
    const getUserProfile = vi.fn().mockResolvedValue({ id: "ACoMayReal", public_picture_url: "https://img/may" });
    vi.doMock("@/lib/unipile", () => ({ getUnipile: () => ({ getUserChat, listMessages, getUserProfile }) }));
    vi.resetModules();
    const { loadChatHistory: load } = await import("@/lib/sync/inbox");
    db.tables.conversations[0].attendee_provider_id = "pub:--maychan";
    db.tables.linkedin_relations = [{ account_id: "acc1", workspace_id: WS, provider_id: "pub:--maychan", public_identifier: "--maychan" }];
    db.tables.profile_positions = [];
    getUserChat.mockResolvedValue({ data: [] });
    await load("c1");
    expect(getUserProfile).toHaveBeenCalledWith("u1", "--maychan");
    expect(getUserChat).toHaveBeenCalledWith("u1", "ACoMayReal");
    expect(db.tables.conversations[0]).toMatchObject({ attendee_provider_id: "ACoMayReal", attendee_avatar_url: "https://img/may" });
    expect(db.tables.linkedin_relations[0].provider_id).toBe("ACoMayReal");
  });
});
