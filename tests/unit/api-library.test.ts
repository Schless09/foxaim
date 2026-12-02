import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: db.client.from }) }));
vi.mock("@/lib/auth/context", () => ({ ForbiddenError: class extends Error {}, AuthError: class extends Error {} }));
const { findProspects, tagProspects, tagProspectsInput, listTemplates } = await import("@/lib/api/library");

const WS = "ws-1";
const ctx = () => ({ db: db.client, workspaceId: WS, keyId: "k1", grantId: null, userId: "u1", client: "claude-code" });

beforeEach(() => {
  db = createFakeDb({
    prospects: [
      { id: "p1", workspace_id: WS, first_name: "Jane", last_name: "Doe", linkedin_url: "https://linkedin.com/in/jane-doe", linkedin_url_normalized: "https://www.linkedin.com/in/jane-doe", company: "Acme", job_title: "CTO", email: null, deleted_at: null, created_at: "2026-11-02" },
      { id: "p2", workspace_id: WS, first_name: "Sam", last_name: "Lee", linkedin_url: "https://linkedin.com/in/sam", linkedin_url_normalized: "https://www.linkedin.com/in/sam", company: "Initech", job_title: "VP Sales", email: "sam@initech.com", deleted_at: null, created_at: "2026-11-03" },
      { id: "p-del", workspace_id: WS, first_name: "Gone", last_name: null, linkedin_url: "x", linkedin_url_normalized: "https://www.linkedin.com/in/gone", company: "Acme", job_title: null, email: null, deleted_at: "2026-11-01", created_at: "2026-11-01" },
      { id: "p-other", workspace_id: "ws-2", first_name: "Jane", last_name: "Other", linkedin_url: "y", linkedin_url_normalized: "https://www.linkedin.com/in/jane-doe", company: "Acme", job_title: null, email: null, deleted_at: null, created_at: "2026-11-04" },
    ],
    tags: [{ id: "t1", workspace_id: WS, name: "Hot" }],
    prospect_tags: [{ workspace_id: WS, prospect_id: "p1", tag_id: "t1" }],
    prospect_custom_fields: [{ workspace_id: WS, prospect_id: "p1", key: "pain_point", value: "hiring" }],
    campaigns: [{ id: "c1", workspace_id: WS, name: "Founders" }],
    campaign_prospects: [{ workspace_id: WS, campaign_id: "c1", prospect_id: "p1", status: "in_progress", connection_status: "pending" }],
    templates: [
      { id: "tpl1", workspace_id: WS, name: "Warm intro", kind: "connection_request", body: "Hi {{first_name}}", deleted_at: null, updated_at: "2026-11-05" },
      { id: "tpl2", workspace_id: WS, name: "Follow up", kind: "message", body: "…", deleted_at: null, updated_at: "2026-11-06" },
      { id: "tpl3", workspace_id: WS, name: "Old", kind: "message", body: "…", deleted_at: "2026-11-01", updated_at: "2026-11-07" },
      { id: "tpl4", workspace_id: "ws-2", name: "Not yours", kind: "message", body: "…", deleted_at: null, updated_at: "2026-11-08" },
    ],
  });
});

describe("find_prospects", () => {
  it("finds by LinkedIn URL in this workspace only, with tags, fields and campaigns", async () => {
    const r = await findProspects(ctx(), { linkedin_url: "linkedin.com/in/Jane-Doe/" });
    expect(r.count).toBe(1);
    expect(r.prospects[0]).toMatchObject({
      id: "p1",
      tags: ["Hot"],
      custom_fields: { pain_point: "hiring" },
      campaigns: [{ campaign_id: "c1", name: "Founders", status: "in_progress", connection_status: "pending" }],
    });
  });
  it("searches text across fields and skips deleted prospects", async () => {
    expect((await findProspects(ctx(), { query: "acme" })).prospects.map((p) => p.id)).toEqual(["p1"]);
    expect((await findProspects(ctx(), { query: "initech.com" })).prospects.map((p) => p.id)).toEqual(["p2"]);
  });
  it("filters by campaign and tag, and combines filters", async () => {
    expect((await findProspects(ctx(), { campaign_id: "c1" })).prospects.map((p) => p.id)).toEqual(["p1"]);
    expect((await findProspects(ctx(), { tag: "hot" })).prospects.map((p) => p.id)).toEqual(["p1"]);
    expect((await findProspects(ctx(), { tag: "missing" })).count).toBe(0);
    expect((await findProspects(ctx(), { tag: "hot", query: "initech" })).count).toBe(0);
  });
  it("rejects a malformed LinkedIn URL and strips filter syntax from searches", async () => {
    await expect(findProspects(ctx(), { linkedin_url: "https://example.com/x" })).rejects.toMatchObject({ status: 400 });
    await expect(findProspects(ctx(), { query: "a,id.eq.p2" })).resolves.toMatchObject({ count: 0 });
  });
});

describe("tag_prospects", () => {
  it("tags by id and URL, creates missing tags, reports unknowns and audits", async () => {
    const r = await tagProspects(ctx(), tagProspectsInput.parse({ prospect_ids: ["00000000-0000-4000-8000-000000000000"], linkedin_urls: ["linkedin.com/in/sam", "linkedin.com/in/nobody", "not a url"], tags: ["hot", "Q1 list"] }));
    expect(r).toEqual({ tagged: 1, tags: ["hot", "Q1 list"], not_found: ["00000000-0000-4000-8000-000000000000", "not a url", "linkedin.com/in/nobody"] });
    expect(db.tables.tags.map((t) => t.name).sort()).toEqual(["Hot", "Q1 list"]);
    expect(db.tables.prospect_tags.filter((t) => t.prospect_id === "p2")).toHaveLength(2);
    expect(db.tables.audit_logs).toEqual([expect.objectContaining({ action: "prospects.tagged_via_api", api_key_id: "k1" })]);
  });
  it("never touches other workspaces or deleted prospects", async () => {
    const r = await tagProspects(ctx(), tagProspectsInput.parse({ linkedin_urls: ["linkedin.com/in/gone"], tags: ["x"] }));
    expect(r.tagged).toBe(0);
    expect(db.tables.prospect_tags).toHaveLength(1);
  });
  it("requires at least one prospect", () => {
    expect(tagProspectsInput.safeParse({ tags: ["x"] }).success).toBe(false);
  });
});

describe("list_templates", () => {
  it("lists this workspace's live templates, newest first, with filters", async () => {
    expect((await listTemplates(ctx(), {})).templates.map((t) => (t as { id: string }).id)).toEqual(["tpl2", "tpl1"]);
    expect((await listTemplates(ctx(), { kind: "connection_request" })).templates).toHaveLength(1);
    expect((await listTemplates(ctx(), { query: "warm" })).templates.map((t) => (t as { id: string }).id)).toEqual(["tpl1"]);
  });
});
