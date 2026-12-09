import { describe, expect, it } from "vitest";
import { createFakeDb } from "../stubs/fake-supabase";
import { enrollProspects, ingestProspects, IngestError, MAX_INGEST_BATCH } from "@/lib/prospects/ingest";
import { buildImportPlan } from "@/lib/prospects/csv-import";

const WS = "ws-1";
const OTHER = "ws-2";

function candidates(n: number, offset = 0) {
  const rows = Array.from({ length: n }, (_, i) => ({ url: `linkedin.com/in/person-${i + offset}`, first: `P${i + offset}`, team: `t${i}` }));
  return buildImportPlan(rows, { url: "linkedin_url", first: "first_name", team: "custom:team" }).valid;
}

function seed() {
  return createFakeDb({
    campaigns: [
      { id: "c-open", workspace_id: WS, status: "active", deleted_at: null },
      { id: "c-done", workspace_id: WS, status: "completed", deleted_at: null },
      { id: "c-other", workspace_id: OTHER, status: "active", deleted_at: null },
    ],
    prospects: [
      { id: "p-existing", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/person-0", deleted_at: null },
      { id: "p-deleted", workspace_id: WS, linkedin_url_normalized: "https://www.linkedin.com/in/person-1", deleted_at: "2026-01-01" },
      // Same person in another workspace must not be matched.
      { id: "p-foreign", workspace_id: OTHER, linkedin_url_normalized: "https://www.linkedin.com/in/person-2", deleted_at: null },
    ],
    campaign_prospects: [{ id: "cp-1", workspace_id: WS, campaign_id: "c-open", prospect_id: "p-existing" }],
  });
}

describe("ingestProspects", () => {
  it("creates new prospects, reuses and restores existing ones, and enrolls them", async () => {
    const db = seed();
    const r = await ingestProspects(db.client, candidates(4), { workspaceId: WS, campaignId: "c-open", source: "api" });
    expect(r).toMatchObject({ created: 2, existing: 2, addedToCampaign: 3, alreadyInCampaign: 1 });
    expect(r.prospectIds).toHaveLength(4);

    const mine = db.tables.prospects.filter((p) => p.workspace_id === WS);
    expect(mine).toHaveLength(4);
    expect(mine.find((p) => p.id === "p-deleted")!.deleted_at).toBeNull();
    expect(mine.filter((p) => p.source === "api")).toHaveLength(2);
    expect(db.tables.prospects.find((p) => p.id === "p-foreign")!.workspace_id).toBe(OTHER);

    const enrolled = db.tables.campaign_prospects.filter((cp) => cp.campaign_id === "c-open");
    expect(enrolled).toHaveLength(4);
    expect(enrolled.every((cp) => cp.workspace_id === WS)).toBe(true);
    expect(db.tables.prospect_custom_fields).toHaveLength(4);
  });

  it("is idempotent when the same batch is sent twice", async () => {
    const db = seed();
    await ingestProspects(db.client, candidates(3), { workspaceId: WS, campaignId: "c-open", source: "api" });
    const again = await ingestProspects(db.client, candidates(3), { workspaceId: WS, campaignId: "c-open", source: "api" });
    expect(again).toMatchObject({ created: 0, existing: 3, addedToCampaign: 0, alreadyInCampaign: 3 });
    expect(db.tables.campaign_prospects.filter((cp) => cp.campaign_id === "c-open")).toHaveLength(3);
  });

  it("dry run reports the outcome without writing", async () => {
    const db = seed();
    const before = JSON.stringify(db.tables);
    const r = await ingestProspects(db.client, candidates(4), { workspaceId: WS, campaignId: "c-open", source: "api", dryRun: true });
    expect(r).toMatchObject({ created: 2, existing: 2, addedToCampaign: 3, alreadyInCampaign: 1 });
    expect(JSON.stringify(db.tables)).toBe(before);
    expect(db.calls.every((c) => c.op === "select")).toBe(true);
  });

  it("rejects missing, foreign and closed campaigns before writing", async () => {
    const db = seed();
    await expect(ingestProspects(db.client, candidates(1, 10), { workspaceId: WS, campaignId: "nope", source: "api" })).rejects.toMatchObject({ code: "campaign_not_found" });
    await expect(ingestProspects(db.client, candidates(1, 10), { workspaceId: WS, campaignId: "c-other", source: "api" })).rejects.toMatchObject({ code: "campaign_not_found" });
    await expect(ingestProspects(db.client, candidates(1, 10), { workspaceId: WS, campaignId: "c-done", source: "api" })).rejects.toMatchObject({ code: "campaign_closed" });
    expect(db.calls.some((c) => c.op !== "select")).toBe(false);
  });

  it("caps batch size", async () => {
    const db = seed();
    await expect(ingestProspects(db.client, candidates(MAX_INGEST_BATCH + 1), { workspaceId: WS, source: "api" })).rejects.toBeInstanceOf(IngestError);
  });

  it("tags prospects, reusing a tag case-insensitively", async () => {
    const db = seed();
    db.tables.tags = [{ id: "tag-1", workspace_id: WS, name: "Claude" }];
    await ingestProspects(db.client, candidates(2, 20), { workspaceId: WS, tagName: "claude", source: "mcp" });
    expect(db.tables.tags).toHaveLength(1);
    expect(db.tables.prospect_tags).toHaveLength(2);
  });

  it("chunks large lookups", async () => {
    const db = seed();
    const r = await ingestProspects(db.client, candidates(250, 100), { workspaceId: WS, campaignId: "c-open", source: "api" });
    expect(r).toMatchObject({ created: 250, addedToCampaign: 250 });
  });
});

describe("enrollProspects", () => {
  it("skips unknown, deleted, foreign and already-enrolled prospects", async () => {
    const db = seed();
    const r = await enrollProspects(db.client, WS, "c-open", ["p-existing", "p-deleted", "p-foreign", "missing"]);
    expect(r).toEqual({ added: 0, alreadyInCampaign: 1, skipped: 3, skippedReplied: 0 });

    db.tables.prospects.push({ id: "p-new", workspace_id: WS, linkedin_url_normalized: "x", deleted_at: null });
    const r2 = await enrollProspects(db.client, WS, "c-open", ["p-new", "p-new"]);
    expect(r2).toEqual({ added: 1, alreadyInCampaign: 0, skipped: 0, skippedReplied: 0 });
  });
});

describe("leads who already replied", () => {
  const url = (slug: string) => `https://www.linkedin.com/in/${slug}`;
  function withReplies() {
    const db = createFakeDb({
      campaigns: [{ id: "c-open", workspace_id: WS, status: "active", deleted_at: null }],
      prospects: [
        { id: "p-fox", workspace_id: WS, linkedin_url_normalized: url("person-0"), email: null, deleted_at: null },
        { id: "p-aimfox", workspace_id: WS, linkedin_url_normalized: url("person-1"), email: null, deleted_at: null },
        { id: "p-mail", workspace_id: WS, linkedin_url_normalized: url("person-2"), email: "Lead@Example.com", deleted_at: null },
        { id: "p-cold", workspace_id: WS, linkedin_url_normalized: url("person-3"), email: null, deleted_at: null },
        // The same person as p-fox, replied in another workspace (e.g. Nirat's).
        { id: "p-fox-other", workspace_id: OTHER, linkedin_url_normalized: url("person-0"), email: null, deleted_at: null },
      ],
      campaign_prospects: [{ id: "cp-x", workspace_id: OTHER, campaign_id: "c-x", prospect_id: "p-fox-other", replied_at: "2026-11-19T00:00:00Z" }],
    });
    const wilbur = createFakeDb({
      unibox_conversations: [
        // Aimfox reply stored with a trailing slash, as some rows are.
        { lead_linkedin_url: `${url("person-1")}/`, lead_email: null, campaign_name: "healthleap_builder", replied_at: "2026-11-19T00:00:00Z" },
        // Instantly email reply, no LinkedIn URL.
        { lead_linkedin_url: null, lead_email: "lead@example.com", campaign_name: "Instantly", replied_at: "2026-11-20T00:00:00Z" },
        // Contacted but never answered: still fine to enroll.
        { lead_linkedin_url: url("person-3"), lead_email: null, campaign_name: "healthleap_builder", replied_at: null },
      ],
    });
    return { db, wilbur };
  }

  it("enrollProspects leaves out anyone who replied in FoxAim, Aimfox or by email", async () => {
    const { db, wilbur } = withReplies();
    const r = await enrollProspects(db.client, WS, "c-open", ["p-fox", "p-aimfox", "p-mail", "p-cold"], { wilbur: wilbur.client });
    expect(r).toEqual({ added: 1, alreadyInCampaign: 0, skipped: 0, skippedReplied: 3 });
    expect(db.tables.campaign_prospects.filter((cp) => cp.campaign_id === "c-open").map((cp) => cp.prospect_id)).toEqual(["p-cold"]);
  });

  it("allowReplied lets a teammate's deliberate move through", async () => {
    const { db, wilbur } = withReplies();
    const r = await enrollProspects(db.client, WS, "c-open", ["p-fox", "p-aimfox"], { wilbur: wilbur.client, allowReplied: true });
    expect(r).toMatchObject({ added: 2, skippedReplied: 0 });
  });

  it("ingestProspects reports them on real runs and dry runs", async () => {
    const plan = buildImportPlan(
      [{ url: "linkedin.com/in/person-1/" }, { url: "linkedin.com/in/person-3" }, { url: "linkedin.com/in/brand-new" }],
      { url: "linkedin_url" },
    ).valid;
    const dry = withReplies();
    const d = await ingestProspects(dry.db.client, plan, { workspaceId: WS, campaignId: "c-open", source: "api", dryRun: true, wilbur: dry.wilbur.client });
    expect(d).toMatchObject({ addedToCampaign: 2, skippedReplied: 1 });

    const real = withReplies();
    const r = await ingestProspects(real.db.client, plan, { workspaceId: WS, campaignId: "c-open", source: "api", wilbur: real.wilbur.client });
    expect(r).toMatchObject({ created: 1, existing: 2, addedToCampaign: 2, skippedReplied: 1 });
  });

  it("refuses to enroll anyone when Wilbur can't be read", async () => {
    const { db } = withReplies();
    const broken = { from: () => ({ select: () => ({ in: () => ({ not: async () => ({ data: null, error: { message: "boom" } }) }) }) }) };
    await expect(enrollProspects(db.client, WS, "c-open", ["p-cold"], { wilbur: broken as never })).rejects.toThrow(/earlier replies/);
    expect(db.tables.campaign_prospects.filter((cp) => cp.campaign_id === "c-open")).toHaveLength(0);
  });
});
