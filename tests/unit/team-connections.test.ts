import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import type { LinkedInAccount } from "@/lib/db/types";

let db: FakeDb;
const listRelations = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
const getUserProfile = vi.fn();
vi.mock("@/lib/unipile", () => ({ getUnipile: () => ({ listRelations, getUserProfile }) }));

const { recordExistingConnection, backfillPagesThisRun, backfillRelations, nextBackfillAt, runDueBackfills, keepForNetwork, resolvePlaceholder, reconcileRelations, connectedBeforeAdded, normalizePublicIdentifier, relationRow, BACKFILL_MAX_PAGES_PER_RUN, BACKFILL_MIN_GAP_MINUTES } = await import("@/lib/sync/connections");
const { findTeamConnections, pickConnectedSender, summarizeTeamConnections, describeTeammates } = await import("@/lib/campaigns/team-connections");
const { warmSteps, warmCampaignName, DEFAULT_WARM_MESSAGE } = await import("@/lib/campaigns/warm-split");

const WS = "ws-1";
const account = (over: Partial<LinkedInAccount> = {}) =>
  ({ id: "acc1", workspace_id: WS, unipile_account_id: "u1", relations_bootstrapped: true, relations_backfilled_at: null, relations_backfill_cursor: null, last_relations_sync_at: "2026-12-01T00:00:00Z", ...over }) as LinkedInAccount;
const rel = (id: string, pub: string, created_at = "2025-01-01T00:00:00Z") => ({ created_at, user: { id, public_identifier: pub } });

beforeEach(() => {
  listRelations.mockReset();
  getUserProfile.mockReset();
  db = createFakeDb({ linkedin_accounts: [account()], linkedin_relations: [] });
});

describe("full connection import", () => {
  it("pages through every connection, saving the cursor, then marks the account done", async () => {
    listRelations
      .mockResolvedValueOnce({ data: [rel("A1", "Ann-B"), rel("A2", "bob%C3%A9")], next_cursor: "c1" })
      .mockResolvedValueOnce({ data: [rel("A3", "carl")], next_cursor: "c2" });
    const first = await backfillRelations(account(), { maxPages: 2 });
    expect(first).toEqual({ done: false, added: 3 });
    expect(db.tables.linkedin_accounts[0].relations_backfill_cursor).toBe("c2");
    expect(db.tables.linkedin_relations.map((r) => r.public_identifier)).toEqual(["ann-b", "bobé", "carl"]);

    listRelations.mockResolvedValueOnce({ data: [rel("A4", "dee")], next_cursor: null });
    const second = await backfillRelations(account({ relations_backfill_cursor: "c2" }), { maxPages: 5 });
    expect(listRelations).toHaveBeenLastCalledWith("u1", { cursor: "c2", limit: 50 });
    expect(second).toEqual({ done: true, added: 1 });
    expect(db.tables.linkedin_accounts[0]).toMatchObject({ relations_backfill_cursor: null, relations_backfilled_at: expect.any(String) });
  });

  it("leaves connections made since the last incremental sync to it, so they're announced as new", async () => {
    listRelations.mockResolvedValueOnce({ data: [rel("NEW", "fresh", "2026-12-01T10:00:00Z"), rel("OLD", "old")], next_cursor: null });
    await backfillRelations(account(), { maxPages: 5 });
    expect(db.tables.linkedin_relations.map((r) => r.provider_id)).toEqual(["OLD"]);
  });

  it("waits for the incremental baseline and does nothing once finished", async () => {
    expect(await backfillRelations(account({ relations_bootstrapped: false }))).toEqual({ done: false, added: 0 });
    expect(await backfillRelations(account({ relations_backfilled_at: "2026-12-01" }))).toEqual({ done: true, added: 0 });
    expect(listRelations).not.toHaveBeenCalled();
  });

  it("saves each connection's profile details and refreshes people already saved", async () => {
    db.tables.linkedin_relations.push({ account_id: "acc1", workspace_id: WS, provider_id: "A1", public_identifier: "ann" });
    listRelations.mockResolvedValueOnce({
      data: [
        { created_at: "2024-05-01T00:00:00Z", user: { id: "A1", public_identifier: "Ann", first_name: "Ann", last_name: "Lee", description: "VP Sales at Acme", public_picture_url: "https://img/ann", specifics: { location: "Berlin, Germany", industry: "Software Development" } } },
        { user: { id: "B2", public_identifier: "bob", display_name: "Bob Ray" } },
      ],
      next_cursor: null,
    });
    await backfillRelations(account(), { maxPages: 5 });
    expect(db.tables.linkedin_relations).toHaveLength(2);
    expect(db.tables.linkedin_relations[0]).toMatchObject({
      provider_id: "A1", first_name: "Ann", last_name: "Lee", display_name: "Ann Lee", headline: "VP Sales at Acme",
      avatar_url: "https://img/ann", profile_url: "https://www.linkedin.com/in/Ann", connected_at: "2024-05-01T00:00:00Z",
      location: "Berlin, Germany", industry: "Software Development",
    });
    expect(db.tables.linkedin_relations[1]).toMatchObject({ provider_id: "B2", display_name: "Bob Ray" });
    expect(db.tables.linkedin_relations[1].connected_at).toBeUndefined();
  });

  it("paces the import within Unipile's 100 calls per account per day", () => {
    expect(backfillPagesThisRun(() => 0)).toBe(1);
    expect(backfillPagesThisRun(() => 0.99)).toBe(BACKFILL_MAX_PAGES_PER_RUN);
    const t0 = Date.parse("2026-12-03T10:00:00Z");
    expect(nextBackfillAt(t0, () => 0)).toBe("2026-12-03T11:00:00.000Z");
    expect(nextBackfillAt(t0, () => 1)).toBe("2026-12-03T12:20:00.000Z");
    expect(nextBackfillAt(t0, () => 0.123)).toBe("2026-12-03T11:09:50.400Z"); // not on a fixed minute
    // Worst case: a run every minimum gap reading the maximum, plus the incremental sync (2 pages, up to ~8 times a day).
    expect(((24 * 60) / BACKFILL_MIN_GAP_MINUTES) * BACKFILL_MAX_PAGES_PER_RUN + 16).toBeLessThan(100);
  });

  it("runs the import only at each account's own random slot, once per slot", async () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const base = { workspace_id: WS, status: "running", is_locked: false, relations_bootstrapped: true, relations_backfilled_at: null, deleted_at: null, unipile_account_id: "u", last_relations_sync_at: null };
    db = createFakeDb({
      linkedin_accounts: [
        { ...base, id: "new", relations_backfill_next_at: null },
        { ...base, id: "due", relations_backfill_next_at: "2026-12-03T09:59:00Z" },
        { ...base, id: "later", relations_backfill_next_at: "2026-12-03T10:30:00Z" },
        { ...base, id: "done", relations_backfill_next_at: "2026-12-03T09:00:00Z", relations_backfilled_at: "2026-12-02T00:00:00Z" },
      ],
      workspace_settings: [{ workspace_id: WS, test_mode: false }],
      linkedin_relations: [],
    });
    listRelations.mockResolvedValue({ data: [rel("A1", "ann")], next_cursor: "c2" });
    const r = await runDueBackfills({ now, random: () => 0.5 });
    expect(r).toMatchObject({ scheduled: 1, ran: 1 });
    expect(listRelations).toHaveBeenCalledTimes(2); // 0.5 -> 2 pages, for "due" only
    const byId = Object.fromEntries(db.tables.linkedin_accounts.map((a) => [a.id, a.relations_backfill_next_at]));
    expect(byId.new).toBe("2026-12-03T10:30:00.000Z"); // first slot: a random minute within the hour, no run yet
    expect(byId.due).toBe("2026-12-03T11:40:00.000Z"); // next slot 100 minutes on
    expect(byId.later).toBe("2026-12-03T10:30:00Z");
    // Same minute again: nothing is due, so no more LinkedIn calls.
    await runDueBackfills({ now, random: () => 0.5 });
    expect(listRelations).toHaveBeenCalledTimes(2);
  });

  it("with a network list, keeps only people on it or in prospects", async () => {
    db = createFakeDb({
      network_list: [{ workspace_id: WS, public_identifier: "jane", teammate_public_identifier: "andy" }],
      prospects: [{ workspace_id: WS, provider_id: "ACoP", public_identifier: "pat", deleted_at: null }],
    });
    const rows = [
      { provider_id: "ACoJ", public_identifier: "jane" },
      { provider_id: "ACoP", public_identifier: null },
      { provider_id: "ACoI", public_identifier: "india-person" },
    ];
    expect((await keepForNetwork(WS, rows)).map((r) => r.provider_id)).toEqual(["ACoJ", "ACoP"]);
    expect(await keepForNetwork("ws-without-list", rows)).toHaveLength(3);
  });

  it("with a network list, never bulk-imports and stores only listed people on the first sync", async () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    db = createFakeDb({
      linkedin_accounts: [{ id: "acc1", workspace_id: WS, unipile_account_id: "u1", status: "running", is_locked: false, relations_bootstrapped: true, relations_backfilled_at: null, deleted_at: null, relations_backfill_next_at: "2026-12-03T09:00:00Z" }],
      network_list: [{ workspace_id: WS, public_identifier: "jane", teammate_public_identifier: "andy" }],
      linkedin_relations: [{ account_id: "acc1", workspace_id: WS, provider_id: "pub:jane", public_identifier: "jane" }],
      prospects: [],
    });
    expect(await runDueBackfills({ now })).toMatchObject({ skippedForList: 1, ran: 0 });
    expect(listRelations).not.toHaveBeenCalled();
    expect(db.tables.linkedin_accounts[0].relations_backfilled_at).toBe("2026-12-03T10:00:00.000Z");

    // First incremental sync of a new teammate: Jane is already known (by public identifier), the stranger is dropped.
    listRelations.mockResolvedValue({ data: [rel("ACoJane", "Jane"), rel("ACoStranger", "stranger"), rel("ACoNew", "jane-2")], next_cursor: null });
    db.tables.network_list.push({ workspace_id: WS, public_identifier: "jane-2", teammate_public_identifier: "andy" });
    await reconcileRelations(account({ relations_bootstrapped: false }), { maxPages: 1 });
    expect(db.tables.linkedin_relations.map((r) => r.provider_id).sort()).toEqual(["ACoNew", "pub:jane"]);
  });

  it("never announces a connection made before the account was added as new", async () => {
    db = createFakeDb({
      linkedin_accounts: [account({ created_at: "2026-12-03T00:00:00Z" })],
      linkedin_relations: [],
      network_list: [],
      prospects: [],
      connection_events: [],
    });
    // Old connections the first sync skipped (not on the network list) come back as unknown later.
    listRelations.mockResolvedValue({ data: [rel("ACoOld", "old-friend", "2026-10-28T14:52:14Z")], next_cursor: null });
    const r = await reconcileRelations(account({ created_at: "2026-12-03T00:00:00Z" }), { maxPages: 1 });
    expect(r.newCount).toBe(0);
    expect(db.tables.connection_events).toHaveLength(0);
    expect(db.tables.linkedin_relations.map((x) => x.provider_id)).toEqual(["ACoOld"]);
    expect(connectedBeforeAdded({ created_at: "2026-12-03T00:00:00Z" }, "2026-12-04T00:00:00Z")).toBe(false);
    expect(connectedBeforeAdded({ created_at: "2026-12-03T00:00:00Z" }, null)).toBe(false);
  });

  it("swaps a list person's placeholder for their LinkedIn id before anything is sent", async () => {
    db = createFakeDb({
      linkedin_relations: [{ account_id: "acc1", workspace_id: WS, provider_id: "pub:jane", public_identifier: "jane" }],
      profile_positions: [{ workspace_id: WS, provider_id: "pub:jane", title: "VP" }],
    });
    getUserProfile.mockResolvedValue({ id: "ACoJane", public_picture_url: "https://img/jane", description: "VP Sales at Acme" });
    expect(await resolvePlaceholder(WS, "u1", "pub:jane")).toBe("ACoJane");
    expect(db.tables.linkedin_relations[0]).toMatchObject({ avatar_url: "https://img/jane", headline: "VP Sales at Acme" });
    expect(getUserProfile).toHaveBeenCalledWith("u1", "jane");
    expect(db.tables.linkedin_relations[0].provider_id).toBe("ACoJane");
    expect(db.tables.profile_positions[0].provider_id).toBe("ACoJane");
    expect(await resolvePlaceholder(WS, "u1", "ACoReal")).toBe("ACoReal");
    expect(getUserProfile).toHaveBeenCalledTimes(1);
  });

  it("never reads LinkedIn for a workspace in test mode", async () => {
    db = createFakeDb({
      linkedin_accounts: [{ id: "t", workspace_id: WS, status: "running", is_locked: false, relations_bootstrapped: true, relations_backfilled_at: null, deleted_at: null, relations_backfill_next_at: "2026-12-03T09:00:00Z" }],
      workspace_settings: [{ workspace_id: WS, test_mode: true }],
    });
    await runDueBackfills({ now: Date.parse("2026-12-03T10:00:00Z") });
    expect(listRelations).not.toHaveBeenCalled();
  });

  it("never blanks out saved details with a sparse payload", () => {
    const row = relationRow({ id: "acc1", workspace_id: WS }, { id: "X", headline: null, first_name: "" });
    expect(Object.keys(row).sort()).toEqual(["account_id", "provider_id", "updated_at", "workspace_id"]);
  });

  it("normalizes public identifiers like prospect URLs do", () => {
    expect(normalizePublicIdentifier(" Jane-Doe ")).toBe("jane-doe");
    expect(normalizePublicIdentifier("j%C3%BCrgen")).toBe("jürgen");
    expect(normalizePublicIdentifier("")).toBeNull();
  });
});

describe("team connection lookup", () => {
  beforeEach(() => {
    db = createFakeDb({
      linkedin_accounts: [
        { id: "a", workspace_id: WS, display_name: "Sarah", status: "running", is_paused: false, is_locked: false, relations_backfilled_at: "2026-11-01", deleted_at: null },
        { id: "b", workspace_id: WS, display_name: "Mike", status: "running", is_paused: true, is_locked: false, relations_backfilled_at: null, deleted_at: null },
        { id: "gone", workspace_id: WS, display_name: "Old", status: "removed", is_paused: false, is_locked: false, relations_backfilled_at: null, deleted_at: null },
      ],
      linkedin_relations: [
        { account_id: "a", workspace_id: WS, provider_id: "ACoJane", public_identifier: "jane" },
        { account_id: "b", workspace_id: WS, provider_id: "ACoJane", public_identifier: "jane" },
        { account_id: "b", workspace_id: WS, provider_id: "ACoSalesLead1", public_identifier: null },
        { account_id: "gone", workspace_id: WS, provider_id: "ACoKim", public_identifier: "kim" },
        { account_id: "x", workspace_id: "other", provider_id: "ACoLee", public_identifier: "lee" },
      ],
    });
  });

  it("matches by public identifier, provider id and Sales Navigator id, within the workspace only", async () => {
    const tc = await findTeamConnections(db.client, WS, [
      { key: "p-jane", publicIdentifier: "Jane" },
      { key: "p-sales", publicIdentifier: "ACoSalesLead1" },
      { key: "p-kim", publicIdentifier: "kim" },
      { key: "p-lee", publicIdentifier: "lee" },
      { key: "p-none", providerId: "ACoNobody", publicIdentifier: "nobody" },
    ]);
    expect(Object.fromEntries(tc.matches)).toEqual({ "p-jane": ["a", "b"], "p-sales": ["b"] });
    const s = summarizeTeamConnections(tc, ["b"]);
    expect(s).toMatchObject({ count: 2, connected_to_campaign_sender: 2, still_syncing: [{ account_id: "b", name: "Mike" }] });
    expect(describeTeammates(s)).toBe("2 with Mike, 1 with Sarah");
  });

  it("picks a connected teammate who can send, preferring campaign senders then lighter load", async () => {
    const tc = await findTeamConnections(db.client, WS, [{ key: "p", publicIdentifier: "jane" }]);
    // The primary sender wins over campaign senders and load.
    const usable2 = new Map([["a", { usable: true }], ["c", { usable: true }]]);
    expect(pickConnectedSender(["a", "c"], usable2, new Map([["c", 9]]), new Set(["a"]), "c")).toBe("c");
    // Mike is paused, so Sarah sends even though Mike is preferred.
    expect(pickConnectedSender(["a", "b"], tc.accounts, new Map(), new Set(["b"]))).toBe("a");
    const usable = new Map([["a", { usable: true }], ["c", { usable: true }]]);
    expect(pickConnectedSender(["a", "c"], usable, new Map([["a", 3]]))).toBe("c");
    expect(pickConnectedSender(["a", "c"], usable, new Map([["a", 3]]), new Set(["a"]))).toBe("a");
    expect(pickConnectedSender(["b"], tc.accounts, new Map())).toBeNull();
  });
});

describe("message campaign for warm leads", () => {
  it("drops connection requests and starts with the first remaining step immediately", () => {
    const steps = warmSteps([
      { action: "profile_visit", delay_minutes: 0, body: "", subject: null, template_id: null },
      { action: "connection_request", delay_minutes: 60, body: "Hi", subject: null, template_id: null },
      { action: "message", delay_minutes: 1440, body: "Thanks!", subject: null, template_id: "t1" },
      { action: "message", delay_minutes: 4320, body: "Bump", subject: null, template_id: null },
    ]);
    expect(steps.map((s) => [s.position, s.action, s.delay_minutes, s.body])).toEqual([
      [0, "profile_visit", 0, ""],
      [1, "message", 1440, "Thanks!"],
      [2, "message", 4320, "Bump"],
    ]);
  });

  it("adds a starter message when the source sequence has none", () => {
    expect(warmSteps([{ action: "connection_request", delay_minutes: 0, body: "Hi", subject: null, template_id: null }])).toEqual([
      { action: "message", delay_minutes: 0, body: DEFAULT_WARM_MESSAGE, subject: null, template_id: null, track: "main", ai_mode: null, ai_instructions: null, position: 0 },
    ]);
  });

  it("keeps follow-up tracks and AI steps, and drops acceptance tracks", () => {
    const steps = warmSteps([
      { action: "connection_request", delay_minutes: 0, body: "Hi", subject: null, template_id: null, track: "main", position: 0 },
      { action: "message", delay_minutes: 60, body: "Thanks!", subject: null, template_id: null, track: "main", position: 1 },
      { action: "email", delay_minutes: 0, body: "Instructions", subject: null, template_id: null, track: "not_accepted", position: 2 },
      { action: "email", delay_minutes: 30, body: "Offer a call", subject: null, template_id: null, track: "intent_interested", ai_mode: "review", position: 3 },
    ]);
    expect(steps.map((s) => [s.position, s.track, s.action, s.ai_mode])).toEqual([
      [0, "main", "message", null],
      [1, "intent_interested", "email", "review"],
    ]);
  });

  it("uses the 'When they accept' steps as the sequence when acceptance branches", () => {
    const steps = warmSteps(
      [
        { action: "connection_request", delay_minutes: 0, body: "Hi", subject: null, template_id: null, track: "main", position: 0 },
        { action: "email", delay_minutes: 0, body: "Email on accept", subject: null, template_id: null, track: "accepted", ai_mode: "review", position: 1 },
        { action: "message", delay_minutes: 1440, body: "Then a DM", subject: null, template_id: null, track: "accepted", position: 2 },
      ],
      { on_accept: "branch" },
    );
    expect(steps.map((s) => [s.track, s.action, s.delay_minutes, s.body])).toEqual([
      ["main", "email", 0, "Email on accept"],
      ["main", "message", 1440, "Then a DM"],
    ]);
  });

  it("names the campaign within the length limit", () => {
    expect(warmCampaignName("Founders")).toBe("Founders · 1st connections");
    expect(warmCampaignName("x".repeat(200))).toHaveLength(120);
  });
});

describe("already connected when a campaign tries to invite", () => {
  it("keeps the relation but records no new-connection event", async () => {
    await recordExistingConnection(account(), { id: "ACoThomas", display_name: "Thomas Chester", public_identifier: "thomas" });
    expect(db.tables.linkedin_relations).toEqual([expect.objectContaining({ account_id: "acc1", provider_id: "ACoThomas" })]);
    expect(db.tables.connection_events ?? []).toHaveLength(0);
    expect(db.tables.inbox_events ?? []).toHaveLength(0);
    expect(db.tables.conversations ?? []).toHaveLength(0);
  });
});
