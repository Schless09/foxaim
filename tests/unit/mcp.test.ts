import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

const KEY = "fxa_" + "m".repeat(43);
const WS = "11111111-1111-4111-8111-111111111111";
const CAMP = "33333333-3333-4333-8333-333333333333";
const ARCHIVED = "55555555-5555-4555-8555-555555555555";

let db: FakeDb;
let scopes: string[];
const rpc = vi.fn(async (fn: string, args: { p_secret?: string }) =>
  fn === "verify_api_key"
    ? { data: args.p_secret === KEY ? { key_id: "key-1", workspace_id: WS, user_id: "user-1", role: "manager", scopes } : null, error: null }
    : { data: true, error: null },
);
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc, from: db.client.from }) }));
vi.mock("@/lib/auth/context", () => ({ ForbiddenError: class extends Error {}, AuthError: class extends Error {} }));

const route = await import("@/app/mcp/route");

/** Routes the SDK client's HTTP calls straight into the Next route handler. */
const routeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const handler = { POST: route.POST, GET: route.GET, DELETE: route.DELETE }[req.method as "POST" | "GET" | "DELETE"];
  return handler(req);
};

async function connect(key = KEY) {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://app.foxaim.com/mcp"), {
    fetch: routeFetch as typeof fetch,
    requestInit: { headers: { authorization: `Bearer ${key}`, "user-agent": "claude-code/2.1" } },
  });
  await client.connect(transport);
  return client;
}

const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text: string }[])[0].text;
const json = (r: Awaited<ReturnType<Client["callTool"]>>) => JSON.parse(text(r));

beforeEach(() => {
  scopes = ["campaigns:read", "prospects:write"];
  db = createFakeDb({
    workspaces: [{ id: WS, name: "Acme" }],
    campaigns: [
      { id: CAMP, workspace_id: WS, name: "Founders", status: "active", audience: "business_development", deleted_at: null, created_at: "2026-11-02",
        missing_variable_policy: "skip", variable_fallbacks: {} },
      { id: ARCHIVED, workspace_id: WS, name: "Old", status: "archived", audience: "recruiting", deleted_at: null, created_at: "2026-01-01" },
    ],
    campaign_steps: [{ id: "s1", workspace_id: WS, campaign_id: CAMP, position: 0, action: "connection_request", delay_minutes: 0, body: "Hi {{first_name}}!", subject: null }],
  });
});

describe("MCP server", () => {
  it("rejects requests without a valid key", async () => {
    const res = await route.POST(
      new Request("https://app.foxaim.com/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/);
    await expect(connect("fxa_" + "x".repeat(43))).rejects.toThrow();
  });

  it("initializes with instructions and lists tools allowed by the key's scopes", async () => {
    const client = await connect();
    expect(client.getServerVersion()?.name).toBe("foxaim");
    expect(client.getInstructions()).toMatch(/dry_run=true/);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add_prospects_to_campaign", "get_campaign", "list_campaigns", "list_templates", "set_prospect_emails", "tag_prospects", "whoami"]);
    const add = tools.find((t) => t.name === "add_prospects_to_campaign")!;
    expect(add.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(add.description).toMatch(/dry_run defaults to true here/);
    expect((add.inputSchema.properties as Record<string, unknown>).prospects).toBeTruthy();
    await client.close();

    scopes = ["campaigns:read"];
    const readOnly = await connect();
    expect((await readOnly.listTools()).tools.map((t) => t.name).sort()).toEqual(["get_campaign", "list_campaigns", "list_templates", "whoami"]);

    scopes = ["prospects:read"];
    const lookup = await connect();
    expect((await lookup.listTools()).tools.map((t) => t.name).sort()).toEqual(["find_connections", "find_prospects", "whoami"]);
  });

  it("lists and reads campaigns", async () => {
    const client = await connect();
    const list = json(await client.callTool({ name: "list_campaigns", arguments: {} }));
    expect(list.campaigns.map((c: { id: string }) => c.id)).toEqual([CAMP]);
    const withArchived = json(await client.callTool({ name: "list_campaigns", arguments: { include_archived: true } }));
    expect(withArchived.campaigns).toHaveLength(2);
    const detail = json(await client.callTool({ name: "get_campaign", arguments: { campaign_id: CAMP } }));
    expect(detail.variables.required).toEqual(["first_name"]);
    expect(detail.campaign.audience).toBe("business_development");
  });

  it("filters campaigns by audience", async () => {
    const client = await connect();
    const bd = json(await client.callTool({ name: "list_campaigns", arguments: { audience: "business_development", include_archived: true } }));
    expect(bd.campaigns.map((c: { id: string; audience: string }) => [c.id, c.audience])).toEqual([[CAMP, "business_development"]]);
    const rec = json(await client.callTool({ name: "list_campaigns", arguments: { audience: "recruiting", include_archived: true } }));
    expect(rec.campaigns.map((c: { id: string }) => c.id)).toEqual([ARCHIVED]);
  });

  it("defaults add_prospects_to_campaign to a dry run, then adds on confirmation", async () => {
    const client = await connect();
    const prospects = [{ linkedin_url: "https://www.linkedin.com/in/jane-doe", first_name: "Jane" }, { linkedin_url: "linkedin.com/in/no-name" }];

    const dry = json(await client.callTool({ name: "add_prospects_to_campaign", arguments: { campaign_id: CAMP, prospects } }));
    expect(dry.dry_run).toBe(true);
    expect(dry.summary).toMatchObject({ created: 2, added_to_campaign: 2, missing_variables: 1 });
    expect(dry.preview).toEqual({ action: "connection_request", message: "Hi Jane!" });
    expect(db.tables.prospects ?? []).toHaveLength(0);

    const real = json(await client.callTool({ name: "add_prospects_to_campaign", arguments: { campaign_id: CAMP, prospects, dry_run: false, tag: "From Claude" } }));
    expect(real.summary).toMatchObject({ created: 2, added_to_campaign: 2 });
    expect(db.tables.campaign_prospects).toHaveLength(2);
    expect(db.tables.prospects.every((p) => p.source === "api:claude-code")).toBe(true);
    expect(db.tables.audit_logs).toEqual([expect.objectContaining({ action: "prospects.added_via_api", api_key_id: "key-1" })]);
  });

  it("returns readable tool errors instead of failing the request", async () => {
    const client = await connect();
    const closed = await client.callTool({ name: "add_prospects_to_campaign", arguments: { campaign_id: ARCHIVED, prospects: [{ linkedin_url: "linkedin.com/in/x1" }], dry_run: false } });
    expect(closed.isError).toBe(true);
    expect(text(closed)).toMatch(/^campaign_closed/);

    const missing = await client.callTool({ name: "get_campaign", arguments: { campaign_id: "nope" } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toMatch(/campaign_not_found/);
  });
  it("creates draft campaigns and writes their steps with campaigns:write", async () => {
    scopes = ["campaigns:read", "campaigns:write"];
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["create_campaign", "save_campaign_steps"]));
    expect(names).not.toContain("add_prospects_to_campaign");

    const bad = await client.callTool({
      name: "create_campaign",
      arguments: { name: "Bad", audience: "recruiting", steps: [{ action: "message", delay_minutes: 0, body: "  " }] },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/validation_error/);
    expect(db.tables.campaigns).toHaveLength(2);

    const created = json(await client.callTool({ name: "create_campaign", arguments: { name: "Atlas | Founding Head of Engineering", audience: "recruiting" } }));
    expect(created.campaign).toMatchObject({ name: "Atlas | Founding Head of Engineering", status: "draft", audience: "recruiting" });
    const id = created.campaign.id as string;
    const draftSteps = () => (db.tables.campaign_steps ?? []).filter((r) => r.campaign_id === id);
    expect(draftSteps().length).toBeGreaterThan(0);

    const steps = [
      { action: "connection_request", delay_minutes: 0, body: "Hi {{first_name}}, quick question about {{company}}." },
      { action: "message", delay_minutes: 1440, body: "Thanks {{first_name}}!" },
    ];
    const dry = json(await client.callTool({ name: "save_campaign_steps", arguments: { campaign_id: id, steps } }));
    expect(dry).toMatchObject({ dry_run: true, valid: true });
    expect(dry.preview[0].message).toBe("Hi Alex, quick question about Acme.");
    expect(draftSteps().map((r) => r.body)).not.toContain(steps[1].body);

    const saved = json(await client.callTool({ name: "save_campaign_steps", arguments: { campaign_id: id, steps, dry_run: false } }));
    expect(saved.steps.map((st: { body: string }) => st.body)).toEqual(steps.map((st) => st.body));
    expect(draftSteps()).toHaveLength(2);

    const live = await client.callTool({ name: "save_campaign_steps", arguments: { campaign_id: CAMP, steps, dry_run: false } });
    expect(live.isError).toBe(true);
    expect(text(live)).toMatch(/campaign_not_draft/);
    expect(db.tables.campaign_steps.filter((r) => r.campaign_id === CAMP)).toHaveLength(1);

    expect(db.tables.audit_logs.map((a) => [a.action, a.api_key_id])).toEqual([
      ["campaign.created_via_api", "key-1"],
      ["campaign.steps_saved_via_api", "key-1"],
    ]);
  });
});
