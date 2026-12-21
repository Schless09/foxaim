import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

const KEY = "fxa_" + "k".repeat(43);
const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const CAMP = "33333333-3333-4333-8333-333333333333";
const DRAFT = "44444444-4444-4444-8444-444444444444";
const DONE = "55555555-5555-4555-8555-555555555555";
const FOREIGN = "66666666-6666-4666-8666-666666666666";

let db: FakeDb;
let scopes = ["campaigns:read", "prospects:write"];
const rpc = vi.fn(async (fn: string) =>
  fn === "verify_api_key"
    ? { data: { key_id: "key-1", workspace_id: WS, user_id: "user-1", role: "manager", scopes }, error: null }
    : { data: true, error: null },
);
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => Object.assign(Object.create(db.client), { rpc, from: db.client.from }) }));
vi.mock("@/lib/auth/context", () => ({ ForbiddenError: class extends Error {}, AuthError: class extends Error {} }));

const route = await import("@/app/api/v1/[...path]/route");

/** Sends a request through the catch-all /api/v1 route, as Next.js would. */
const send = (req: Request) => {
  const path = new URL(req.url).pathname.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean);
  const handler = route[req.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE"];
  return handler(req, { params: Promise.resolve({ path }) });
};

const auth = { authorization: `Bearer ${KEY}`, "user-agent": "claude-code/2.1" };
const get = (url: string) => new Request(`https://app.foxaim.com${url}`, { headers: auth });
const post = (url: string, body: unknown) =>
  new Request(`https://app.foxaim.com${url}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  scopes = ["campaigns:read", "prospects:write"];
  db = createFakeDb({
    workspaces: [{ id: WS, name: "Acme" }],
    campaigns: [
      { id: CAMP, workspace_id: WS, name: "Founders", status: "active", description: null, deleted_at: null, created_at: "2026-11-02", launched_at: "2026-11-03",
        timezone: "UTC", working_days: [1, 2, 3, 4, 5], window_start: "09:00", window_end: "17:00", stop_on_reply: true,
        missing_variable_policy: "fallback", variable_fallbacks: { company: "your team" } },
      { id: DRAFT, workspace_id: WS, name: "Draft one", status: "draft", deleted_at: null, created_at: "2026-11-05", missing_variable_policy: "skip", variable_fallbacks: {} },
      { id: DONE, workspace_id: WS, name: "Old", status: "archived", deleted_at: null, created_at: "2026-01-01" },
      { id: FOREIGN, workspace_id: OTHER_WS, name: "Not yours", status: "active", deleted_at: null, created_at: "2026-11-09" },
    ],
    campaign_steps: [
      { id: "s2", workspace_id: WS, campaign_id: CAMP, position: 1, action: "message", delay_minutes: 1440, body: "Thanks {{first_name}}! How is {{pain_point}} going?", subject: null },
      { id: "s1", workspace_id: WS, campaign_id: CAMP, position: 0, action: "connection_request", delay_minutes: 0, body: "Hi {{first_name}}, fellow builder at {{company}}?", subject: null },
    ],
    campaign_senders: [{ id: "cs1", workspace_id: WS, campaign_id: CAMP, account_id: "acc1" }],
    prospects: [{ id: "p-old", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/jane-doe", deleted_at: null }],
    campaign_prospects: [{ id: "cp-old", workspace_id: WS, campaign_id: CAMP, prospect_id: "p-old" }],
    linkedin_accounts: [],
    linkedin_relations: [],
    workspace_settings: [{ workspace_id: WS, primary_sender_account_id: null }],
    sending_jobs: [],
    conversations: [],
    messages: [],
  });
});

describe("GET /api/v1/me", () => {
  it("describes the key", async () => {
    const res = await send(get("/api/v1/me"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ workspace: { id: WS, name: "Acme" }, key: { id: "key-1" }, client: "claude-code" });
  });
  it("401s without a key", async () => {
    const res = await send(new Request("https://app.foxaim.com/api/v1/me"));
    expect(res.status).toBe(401);
  });
});

describe("GET /api/v1/campaigns", () => {
  it("lists only this workspace's campaigns, newest first, hiding archived by default", async () => {
    const res = await send(get("/api/v1/campaigns"));
    const body = await res.json();
    expect(body.campaigns.map((c: { name: string }) => c.name)).toEqual(["Draft one", "Founders"]);
    expect(body.campaigns[0].accepts_prospects).toBe(true);
  });
  it("filters by status and can include archived", async () => {
    const archived = await (await send(get("/api/v1/campaigns?status=archived"))).json();
    expect(archived.campaigns.map((c: { id: string }) => c.id)).toEqual([DONE]);
    const all = await (await send(get("/api/v1/campaigns?include_archived=true"))).json();
    expect(all.campaigns).toHaveLength(3);
    const notAll = await (await send(get("/api/v1/campaigns?include_archived=false"))).json();
    expect(notAll.campaigns).toHaveLength(2);
  });
  it("rejects bad query params and missing scope", async () => {
    expect((await send(get("/api/v1/campaigns?status=nope"))).status).toBe(400);
    scopes = ["prospects:write"];
    const res = await send(get("/api/v1/campaigns"));
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("insufficient_scope");
  });
});

describe("GET /api/v1/campaigns/:id", () => {
  it("returns the ordered sequence and the variables prospects need", async () => {
    const res = await send(get(`/api/v1/campaigns/${CAMP}`));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.steps.map((s: { action: string }) => s.action)).toEqual(["connection_request", "message"]);
    expect(body.variables).toEqual({
      used: ["company", "first_name", "pain_point"],
      standard: ["company", "first_name"],
      custom: ["pain_point"],
      required: ["first_name", "pain_point"],
      fallbacks: { company: "your team" },
      policy: "fallback",
    });
    expect(body.campaign).toMatchObject({ prospect_count: 1, sender_count: 1, accepts_prospects: true });
  });
  it("404s for other workspaces' campaigns and non-uuids", async () => {
    expect((await send(get(`/api/v1/campaigns/${FOREIGN}`))).status).toBe(404);
    expect((await send(get("/api/v1/campaigns/abc"))).status).toBe(404);
  });
});

describe("POST /api/v1/campaigns/:id/prospects", () => {
  const people = [
    { linkedin_url: "https://linkedin.com/in/new-person", first_name: "Sam", custom_fields: { "Pain Point": "hiring" } },
    { linkedin_url: "linkedin.com/in/Jane-Doe", first_name: "Jane" },
    { linkedin_url: "https://linkedin.com/in/no-name" },
    { linkedin_url: "https://example.com/nope" },
    { linkedin_url: "https://www.linkedin.com/in/new-person/" },
  ];

  it("dry run previews counts, problems and the first message without writing", async () => {
    const before = JSON.stringify(db.tables);
    const res = await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: people, dry_run: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toEqual({
      received: 5, valid: 3, invalid: 1, duplicates_in_request: 1, created: 2, existing: 1,
      added_to_campaign: 2, already_in_campaign: 1, skipped_already_replied: 0, missing_variables: 2, first_degree: 0, recently_contacted: 0,
    });
    expect(body.first_degree).toMatchObject({ count: 0, mode: "keep", suggestion: null });
    expect(body.errors).toEqual([{ index: 3, linkedin_url: "https://example.com/nope", error: "Not a linkedin.com URL: https://example.com/nope" }]);
    expect(body.duplicates).toEqual([{ index: 4, linkedin_url: "https://www.linkedin.com/in/new-person" }]);
    expect(body.missing_variables).toEqual([
      { linkedin_url: "https://www.linkedin.com/in/jane-doe", missing: ["pain_point"] },
      { linkedin_url: "https://www.linkedin.com/in/no-name", missing: ["first_name", "pain_point"] },
    ]);
    expect(body.preview).toEqual({ action: "connection_request", message: "Hi Sam, fellow builder at your team?" });
    expect(JSON.stringify(db.tables)).toBe(before);
  });

  it("adds prospects, records the source and audits with the key", async () => {
    const res = await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: people, tag: "From Claude" }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.summary).toMatchObject({ created: 2, added_to_campaign: 2, already_in_campaign: 1 });
    expect(body.preview).toBeUndefined();

    const created = db.tables.prospects.filter((p) => p.source === "api:claude-code");
    expect(created).toHaveLength(2);
    expect(db.tables.prospect_custom_fields).toEqual([expect.objectContaining({ key: "pain_point", value: "hiring" })]);
    expect(db.tables.campaign_prospects.filter((c) => c.campaign_id === CAMP)).toHaveLength(3);
    expect(db.tables.tags).toHaveLength(1);
    expect(db.tables.audit_logs).toEqual([
      expect.objectContaining({ action: "prospects.added_via_api", api_key_id: "key-1", actor_id: "user-1", entity_id: CAMP }),
    ]);

    // Retrying the same request changes nothing.
    const again = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: people }))).json();
    expect(again.summary).toMatchObject({ created: 0, added_to_campaign: 0, already_in_campaign: 3 });
    expect(db.tables.audit_logs).toHaveLength(1);
  });

  it("queues prospects in draft campaigns and says so", async () => {
    const body = await (await send(post(`/api/v1/campaigns/${DRAFT}/prospects`, { prospects: people.slice(0, 1) }))).json();
    expect(body.summary.added_to_campaign).toBe(1);
    expect(body.campaign.sending).toMatch(/nothing is sent until someone launches/);
  });

  it("rejects closed, foreign and unknown campaigns", async () => {
    const closed = await send(post(`/api/v1/campaigns/${DONE}/prospects`, { prospects: people }));
    expect(closed.status).toBe(409);
    expect((await closed.json()).error.code).toBe("campaign_closed");
    expect((await send(post(`/api/v1/campaigns/${FOREIGN}/prospects`, { prospects: people }))).status).toBe(404);
    expect(db.tables.prospects).toHaveLength(1);
  });

  it("reports leads another account contacted within the cooldown, and who goes to the same account", async () => {
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    db.tables.linkedin_accounts = [
      { id: "acc1", workspace_id: WS, display_name: "Mike" },
      { id: "acc2", workspace_id: WS, display_name: "Amy" },
    ];
    db.tables.prospects.push(
      { id: "p-amy", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/amy-lead", deleted_at: null },
      { id: "p-mike", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/mike-lead", deleted_at: null },
      { id: "p-old2", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/long-ago", deleted_at: null },
    );
    db.tables.sending_jobs = [
      // Amy (not a sender here) invited amy-lead 10 days ago.
      { id: "j1", workspace_id: WS, account_id: "acc2", prospect_id: "p-amy", action: "connection_request", status: "succeeded", is_owner_request: false, claimed_at: daysAgo(10), created_at: daysAgo(10) },
      // An owner request and a failed job don't count.
      { id: "j2", workspace_id: WS, account_id: "acc2", prospect_id: "p-mike", action: "connection_request", status: "succeeded", is_owner_request: true, claimed_at: daysAgo(1), created_at: daysAgo(1) },
      { id: "j3", workspace_id: WS, account_id: "acc2", prospect_id: "p-mike", action: "message", status: "failed", is_owner_request: false, claimed_at: daysAgo(1), created_at: daysAgo(1) },
      // Too long ago.
      { id: "j4", workspace_id: WS, account_id: "acc2", prospect_id: "p-old2", action: "message", status: "succeeded", is_owner_request: false, claimed_at: daysAgo(60), created_at: daysAgo(60) },
    ];
    // Mike (a sender here) messaged mike-lead from the LinkedIn app.
    db.tables.conversations = [{ id: "c1", workspace_id: WS, prospect_id: "p-mike" }];
    db.tables.messages = [{ id: "m1", workspace_id: WS, conversation_id: "c1", account_id: "acc1", direction: "outbound", sent_at: daysAgo(3) }];

    const leads = ["amy-lead", "mike-lead", "long-ago", "brand-new"].map((x) => ({ linkedin_url: `https://linkedin.com/in/${x}`, first_name: "X" }));
    const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, dry_run: true }))).json();
    expect(body.summary.recently_contacted).toBe(2);
    expect(body.recently_contacted).toMatchObject({
      days: 15, count: 2, will_skip: 1,
      by_account: [
        { account_id: "acc2", name: "Amy", count: 1, is_campaign_sender: false },
        { account_id: "acc1", name: "Mike", count: 1, is_campaign_sender: true },
      ],
    });
    expect(body.recently_contacted.prospects.map((p: { linkedin_url: string; contacted_by: string }) => [p.linkedin_url, p.contacted_by]).sort()).toEqual([
      ["https://www.linkedin.com/in/amy-lead", "Amy"],
      ["https://www.linkedin.com/in/mike-lead", "Mike"],
    ]);
    expect(body.recently_contacted.suggestion).toMatch(/2 leads were contacted by one of your accounts in the last 15 days .*1 go to the same account here; 1 will be skipped/);

    db.tables.workspace_settings[0].contact_cooldown_days = 0;
    const off = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, dry_run: true }))).json();
    expect(off.recently_contacted).toMatchObject({ days: 0, count: 0, suggestion: null });
  });

  describe("leads who are already 1st-degree connections of a teammate", () => {
    const leads = [
      { linkedin_url: "https://linkedin.com/in/warm-one", first_name: "Warm" },
      { linkedin_url: "https://linkedin.com/in/Warm-Two", first_name: "Toasty" },
      { linkedin_url: "https://linkedin.com/in/cold-one", first_name: "Cold" },
    ];
    beforeEach(() => {
      db.tables.linkedin_accounts = [
        { id: "acc1", workspace_id: WS, display_name: "Mike", status: "running", is_paused: false, is_locked: false, relations_backfilled_at: "2026-11-30", deleted_at: null },
        { id: "acc2", workspace_id: WS, display_name: "Sarah", status: "running", is_paused: false, is_locked: false, relations_backfilled_at: null, deleted_at: null },
        { id: "acc-x", workspace_id: OTHER_WS, display_name: "Elsewhere", status: "running", is_paused: false, is_locked: false, relations_backfilled_at: "2026-11-30", deleted_at: null },
      ];
      db.tables.linkedin_relations = [
        { account_id: "acc2", workspace_id: WS, provider_id: "ACo1", public_identifier: "warm-one" },
        { account_id: "acc1", workspace_id: WS, provider_id: "ACo2", public_identifier: "warm-two" },
        // Another workspace's connection to the cold lead must not count.
        { account_id: "acc-x", workspace_id: OTHER_WS, provider_id: "ACo3", public_identifier: "cold-one" },
      ];
    });

    it("dry run reports them by teammate and suggests a split", async () => {
      const before = JSON.stringify(db.tables);
      const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, dry_run: true }))).json();
      expect(body.summary.first_degree).toBe(2);
      expect(body.first_degree).toMatchObject({
        count: 2,
        connected_to_campaign_sender: 1,
        by_teammate: [
          { account_id: "acc1", name: "Mike", count: 1, is_campaign_sender: true },
          { account_id: "acc2", name: "Sarah", count: 1, is_campaign_sender: false },
        ],
        still_syncing: [{ account_id: "acc2", name: "Sarah" }],
      });
      expect(body.first_degree.prospects).toEqual([
        { linkedin_url: "https://www.linkedin.com/in/warm-one", connected_to: ["Sarah"] },
        { linkedin_url: "https://www.linkedin.com/in/warm-two", connected_to: ["Mike"] },
      ]);
      expect(body.first_degree.suggestion).toMatch(/2 of these leads are already 1st-degree connections \(1 with Mike, 1 with Sarah\)/);
      expect(JSON.stringify(db.tables)).toBe(before);

      const split = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, dry_run: true, first_degree: "split" }))).json();
      expect(split.summary).toMatchObject({ added_to_campaign: 1, created: 3 });
      expect(split.split).toMatchObject({ would_create: "Founders · 1st connections", moved: 2 });
      expect(JSON.stringify(db.tables)).toBe(before);
    });

    it("split moves them to a draft message campaign assigned to the connected teammate", async () => {
      const res = await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, first_degree: "split" }));
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.summary).toMatchObject({ created: 3, added_to_campaign: 1 });
      const target = db.tables.campaigns.find((c) => c.name === "Founders · 1st connections")!;
      expect(target).toMatchObject({ status: "draft", workspace_id: WS, timezone: "UTC", missing_variable_policy: "fallback" });
      expect(body.split).toMatchObject({ campaign: { id: target.id, created: true }, moved: 2 });

      // The connection request is dropped; the follow-up message becomes step 1.
      const steps = db.tables.campaign_steps.filter((s) => s.campaign_id === target.id);
      expect(steps).toEqual([expect.objectContaining({ position: 0, action: "message", delay_minutes: 0, body: "Thanks {{first_name}}! How is {{pain_point}} going?" })]);
      expect(db.tables.campaign_senders.filter((s) => s.campaign_id === target.id).map((s) => s.account_id).sort()).toEqual(["acc1", "acc2"]);

      const idByUrl = (u: string) => db.tables.prospects.find((p) => p.linkedin_url_normalized === u)!.id;
      const warmRows = db.tables.campaign_prospects.filter((c) => c.campaign_id === target.id);
      expect(warmRows.map((r) => [r.prospect_id, r.assigned_account_id, r.status, r.connection_status]).sort()).toEqual(
        [
          [idByUrl("https://www.linkedin.com/in/warm-one"), "acc2", "pending", "connected"],
          [idByUrl("https://www.linkedin.com/in/warm-two"), "acc1", "pending", "connected"],
        ].sort(),
      );
      const sourceIds = db.tables.campaign_prospects.filter((c) => c.campaign_id === CAMP).map((c) => c.prospect_id);
      expect(sourceIds).toContain(idByUrl("https://www.linkedin.com/in/cold-one"));
      expect(sourceIds).not.toContain(idByUrl("https://www.linkedin.com/in/warm-one"));
    });

    it("split moves a never-contacted lead out of the source campaign, but not one already contacted", async () => {
      db.tables.prospects.push(
        { id: "p-w1", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/warm-one", public_identifier: "warm-one", deleted_at: null },
        { id: "p-w2", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/warm-two", public_identifier: "warm-two", deleted_at: null },
      );
      db.tables.campaign_prospects.push(
        { id: "cp-w1", workspace_id: WS, campaign_id: CAMP, prospect_id: "p-w1", status: "unassigned", current_step: 0, invited_at: null },
        { id: "cp-w2", workspace_id: WS, campaign_id: CAMP, prospect_id: "p-w2", status: "in_progress", current_step: 1, invited_at: "2026-11-20" },
      );
      const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads.slice(0, 2), first_degree: "split" }))).json();
      expect(body.split).toMatchObject({ moved: 1, removed_from_source: 1, already_contacted: 1 });
      expect(db.tables.campaign_prospects.find((c) => c.id === "cp-w1")).toBeUndefined();
      expect(db.tables.campaign_prospects.find((c) => c.id === "cp-w2")).toBeDefined();
    });

    it("skip leaves them out entirely", async () => {
      const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, first_degree: "skip" }))).json();
      expect(body.summary).toMatchObject({ created: 1, added_to_campaign: 1, first_degree: 2 });
      expect(db.tables.prospects.map((p) => p.linkedin_url_normalized)).not.toContain("https://www.linkedin.com/in/warm-one");
      expect(db.tables.campaigns).toHaveLength(4);
    });

    it("the primary sender takes leads it is connected to, even over a campaign sender", async () => {
      // Both Mike (a campaign sender) and Sarah (primary) know warm-two.
      db.tables.linkedin_relations.push({ account_id: "acc2", workspace_id: WS, provider_id: "ACo2", public_identifier: "warm-two" });
      db.tables.workspace_settings[0].primary_sender_account_id = "acc2";
      const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, first_degree: "split" }))).json();
      expect(body.first_degree.primary_sender).toEqual({ account_id: "acc2", name: "Sarah", usable: true });
      expect(body.first_degree.by_teammate[0]).toMatchObject({ name: "Sarah", is_primary_sender: true, count: 2 });
      const target = db.tables.campaigns.find((c) => c.name === "Founders · 1st connections")!;
      expect(db.tables.campaign_prospects.filter((c) => c.campaign_id === target.id).map((c) => c.assigned_account_id)).toEqual(["acc2", "acc2"]);
    });

    it("falls back to another connected teammate when the primary sender can't send", async () => {
      db.tables.linkedin_relations.push({ account_id: "acc2", workspace_id: WS, provider_id: "ACo2", public_identifier: "warm-two" });
      db.tables.workspace_settings[0].primary_sender_account_id = "acc2";
      db.tables.linkedin_accounts[1].is_paused = true;
      const body = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, first_degree: "split" }))).json();
      expect(body.first_degree.primary_sender).toMatchObject({ name: "Sarah", usable: false });
      // warm-two goes to Mike; warm-one (only Sarah knows them) stays in the source campaign.
      expect(body.split).toMatchObject({ moved: 1, no_usable_teammate: 1 });
      const target = db.tables.campaigns.find((c) => c.name === "Founders · 1st connections")!;
      expect(db.tables.campaign_prospects.filter((c) => c.campaign_id === target.id).map((c) => c.assigned_account_id)).toEqual(["acc1"]);
    });

    it("split refuses a target campaign that sends connection requests", async () => {
      const res = await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: leads, first_degree: "split", split_campaign_id: CAMP }));
      expect(res.status).toBe(400);
    });
  });

  it("validates the body and requires the write scope", async () => {
    const empty = await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: [] }));
    expect(empty.status).toBe(400);
    const tooMany = await send(
      post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: Array.from({ length: 501 }, (_, i) => ({ linkedin_url: `linkedin.com/in/p${i}` })) }),
    );
    expect(tooMany.status).toBe(400);
    const noUrl = await (await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: [{ first_name: "x" }] }))).json();
    expect(noUrl.error.details[0].path).toBe("prospects.0.linkedin_url");

    scopes = ["campaigns:read"];
    expect((await send(post(`/api/v1/campaigns/${CAMP}/prospects`, { prospects: people }))).status).toBe(403);
  });
});

describe("registry-driven router", () => {
  it("404s unknown endpoints and 405s wrong methods", async () => {
    const unknown = await send(get("/api/v1/nope"));
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error.code).toBe("not_found");
    const wrong = await send(new Request(`https://app.foxaim.com/api/v1/campaigns`, { method: "DELETE", headers: auth }));
    expect(wrong.status).toBe(405);
  });

  it("enforces each operation's scope", async () => {
    scopes = ["campaigns:read"];
    const res = await send(get("/api/v1/prospects?query=jane"));
    expect(res.status).toBe(403);
    expect((await res.json()).error.details).toEqual({ required_scope: "prospects:read" });
    expect((await send(get("/api/v1/templates"))).status).toBe(200);
  });

  it("coerces typed query params but keeps strings as strings", async () => {
    scopes = ["prospects:read"];
    const res = await send(get("/api/v1/prospects?query=2024&limit=5"));
    expect(res.status).toBe(200);
    expect((await send(get("/api/v1/prospects?limit=lots"))).status).toBe(400);
  });

  it("tags prospects over REST", async () => {
    const res = await send(post("/api/v1/prospects/tags", { linkedin_urls: ["linkedin.com/in/jane-doe"], tags: ["VIP"] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tagged: 1, tags: ["VIP"] });
  });
});

describe("campaigns:write over REST", () => {
  const put = (url: string, body: unknown) =>
    new Request(`https://app.foxaim.com${url}`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  const steps = [{ action: "connection_request", delay_minutes: 0, body: "Hi {{first_name}}" }, { action: "message", delay_minutes: 1440, body: "Thanks!" }];

  it("needs the campaigns:write scope", async () => {
    const res = await send(post("/api/v1/campaigns", { name: "X", audience: "recruiting" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("insufficient_scope");
    expect((await send(put(`/api/v1/campaigns/${DRAFT}/steps`, { steps }))).status).toBe(403);
  });

  it("creates a draft with its sequence and rewrites draft steps only", async () => {
    scopes = ["campaigns:write"];
    const res = await send(post("/api/v1/campaigns", { name: "Atlas", audience: "recruiting", steps }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.campaign).toMatchObject({ name: "Atlas", status: "draft", audience: "recruiting" });
    expect(body.steps).toHaveLength(2);

    const bad = await send(post("/api/v1/campaigns", { name: "Bad", audience: "recruiting", steps: [{ action: "message", delay_minutes: 0, body: "" }] }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("validation_error");

    const saved = await send(put(`/api/v1/campaigns/${DRAFT}/steps`, { steps }));
    expect(saved.status).toBe(200);
    expect(db.tables.campaign_steps.filter((r) => r.campaign_id === DRAFT)).toHaveLength(2);

    const live = await send(put(`/api/v1/campaigns/${CAMP}/steps`, { steps }));
    expect(live.status).toBe(409);
    expect((await live.json()).error.code).toBe("campaign_not_draft");
    expect((await send(put(`/api/v1/campaigns/${FOREIGN}/steps`, { steps }))).status).toBe(404);
  });
});
