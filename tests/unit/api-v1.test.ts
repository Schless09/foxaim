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
      added_to_campaign: 2, already_in_campaign: 1, missing_variables: 2,
    });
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
