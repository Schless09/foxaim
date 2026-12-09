import "server-only";
/**
 * Persisting prospects and enrolling them in campaigns. Shared by the app
 * (server actions, RLS-bound user client) and the public API / MCP server
 * (service-role client after API key verification).
 *
 * Because callers may pass the service-role client, every query here is
 * explicitly scoped to `workspaceId`. Never rely on RLS in this module.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { check, UserFacingError } from "@/lib/actions";
import type { ImportCandidate } from "./csv-import";
import { findPriorReplies } from "./prior-replies";

/** Batch limit for one ingest call (matches the CSV importer's batch size). */
export const MAX_INGEST_BATCH = 500;
/** Keep `.in()` filters short enough for PostgREST's URL length limit. */
const IN_CHUNK = 100;

export type IngestErrorCode = "campaign_not_found" | "campaign_closed" | "batch_too_large";

export class IngestError extends UserFacingError {
  constructor(
    public readonly code: IngestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IngestError";
  }
}

export type IngestOptions = {
  workspaceId: string;
  campaignId?: string;
  tagName?: string;
  /** Stored on new prospects, e.g. "csv", "api", "mcp". */
  source: string;
  /** Compute the outcome without writing anything. */
  dryRun?: boolean;
  /** Enroll people who already replied to us (a teammate moving a live conversation on purpose). */
  allowReplied?: boolean;
  /** Wilbur client for the earlier-reply check; null skips Wilbur. Defaults to the configured one. */
  wilbur?: SupabaseClient | null;
};

export type IngestResult = {
  created: number;
  existing: number;
  addedToCampaign: number;
  alreadyInCampaign: number;
  /** Not enrolled because they already replied to us somewhere (FoxAim, Aimfox or Instantly). */
  skippedReplied: number;
  /** Prospect ids touched (empty on dry runs for prospects that would be new). */
  prospectIds: string[];
};

type ProspectRow = { id: string; linkedin_url_normalized: string; deleted_at: string | null };

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Throws unless the campaign exists in the workspace and still accepts prospects. */
export async function assertCampaignOpen(db: SupabaseClient, workspaceId: string, campaignId: string) {
  const { data: camp } = await db
    .from("campaigns")
    .select("id, status")
    .eq("id", campaignId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!camp) throw new IngestError("campaign_not_found", "Campaign not found");
  if (camp.status === "completed" || camp.status === "archived") {
    throw new IngestError("campaign_closed", "Cannot add prospects to a completed or archived campaign");
  }
  return camp as { id: string; status: string };
}

/** Which of `prospectIds` are already enrolled in the campaign. */
async function enrolledIn(db: SupabaseClient, workspaceId: string, campaignId: string, prospectIds: string[]) {
  const enrolled = new Set<string>();
  for (const part of chunks(prospectIds)) {
    const rows = check(
      await db.from("campaign_prospects").select("prospect_id").eq("workspace_id", workspaceId).eq("campaign_id", campaignId).in("prospect_id", part),
    ) as { prospect_id: string }[];
    for (const r of rows) enrolled.add(r.prospect_id);
  }
  return enrolled;
}

/**
 * Upserts validated candidates as prospects (deduped on the normalized
 * LinkedIn URL, restoring soft-deleted ones), writes custom fields, optionally
 * tags them, and optionally enrolls them in a campaign as "unassigned".
 */
export async function ingestProspects(db: SupabaseClient, candidates: ImportCandidate[], opts: IngestOptions): Promise<IngestResult> {
  const { workspaceId, campaignId, tagName, source, dryRun = false } = opts;
  if (candidates.length > MAX_INGEST_BATCH) {
    throw new IngestError("batch_too_large", `At most ${MAX_INGEST_BATCH} prospects per request`);
  }
  const result: IngestResult = { created: 0, existing: 0, addedToCampaign: 0, alreadyInCampaign: 0, skippedReplied: 0, prospectIds: [] };
  if (candidates.length === 0) return result;
  if (campaignId) await assertCampaignOpen(db, workspaceId, campaignId);

  // Defensive: callers normally dedupe already (buildImportPlan does).
  const unique = [...new Map(candidates.map((c) => [c.linkedin_url_normalized, c])).values()];

  const existing = new Map<string, ProspectRow>();
  for (const part of chunks(unique.map((c) => c.linkedin_url_normalized))) {
    const rows = check(
      await db.from("prospects").select("id, linkedin_url_normalized, deleted_at").eq("workspace_id", workspaceId).in("linkedin_url_normalized", part),
    ) as ProspectRow[];
    for (const r of rows) existing.set(r.linkedin_url_normalized, r);
  }
  const toInsert = unique.filter((c) => !existing.has(c.linkedin_url_normalized));
  result.existing = unique.length - toInsert.length;
  result.created = toInsert.length;

  if (dryRun) {
    const existingIds = [...existing.values()].map((r) => r.id);
    result.prospectIds = existingIds;
    if (campaignId) {
      const enrolled = await enrolledIn(db, workspaceId, campaignId, existingIds);
      result.alreadyInCampaign = enrolled.size;
      const idOf = (url: string) => existing.get(url)?.id ?? `new:${url}`;
      const pending = unique.filter((c) => !enrolled.has(idOf(c.linkedin_url_normalized)));
      if (!opts.allowReplied) {
        const replied = await findPriorReplies(db, pending.map((c) => ({ prospectId: idOf(c.linkedin_url_normalized), url: c.linkedin_url_normalized, email: c.email })), { wilbur: opts.wilbur });
        result.skippedReplied = replied.size;
      }
      result.addedToCampaign = pending.length - result.skippedReplied;
    }
    return result;
  }

  // Restore soft-deleted prospects that are re-imported.
  const restored = [...existing.values()].filter((r) => r.deleted_at).map((r) => r.id);
  for (const part of chunks(restored)) {
    check(await db.from("prospects").update({ deleted_at: null }).eq("workspace_id", workspaceId).in("id", part));
  }

  if (toInsert.length) {
    const inserted = check(
      await db
        .from("prospects")
        .insert(
          toInsert.map((v) => ({
            workspace_id: workspaceId, first_name: v.first_name, last_name: v.last_name, linkedin_url: v.linkedin_url,
            linkedin_url_normalized: v.linkedin_url_normalized, public_identifier: v.public_identifier, company: v.company,
            job_title: v.job_title, email: v.email, source,
          })),
        )
        .select("id, linkedin_url_normalized"),
    ) as { id: string; linkedin_url_normalized: string }[];
    for (const r of inserted) existing.set(r.linkedin_url_normalized, { ...r, deleted_at: null });
  }

  const idFor = (url: string) => existing.get(url)!.id;
  const custom = unique.flatMap((v) =>
    Object.entries(v.custom).map(([key, value]) => ({ workspace_id: workspaceId, prospect_id: idFor(v.linkedin_url_normalized), key, value })),
  );
  if (custom.length) check(await db.from("prospect_custom_fields").upsert(custom, { onConflict: "prospect_id,key" }));

  const prospectIds = unique.map((v) => idFor(v.linkedin_url_normalized));
  result.prospectIds = prospectIds;

  if (tagName) {
    let tag = (await db.from("tags").select("id").eq("workspace_id", workspaceId).ilike("name", tagName).maybeSingle()).data as { id: string } | null;
    if (!tag) tag = check(await db.from("tags").insert({ workspace_id: workspaceId, name: tagName }).select("id").single()) as { id: string };
    check(
      await db
        .from("prospect_tags")
        .upsert(prospectIds.map((pid) => ({ workspace_id: workspaceId, prospect_id: pid, tag_id: tag!.id })), { onConflict: "prospect_id,tag_id", ignoreDuplicates: true }),
    );
  }

  if (campaignId) {
    const r = await enrollProspects(db, workspaceId, campaignId, prospectIds, { campaignChecked: true, allowReplied: opts.allowReplied, wilbur: opts.wilbur });
    result.addedToCampaign = r.added;
    result.alreadyInCampaign = r.alreadyInCampaign;
    result.skippedReplied = r.skippedReplied;
  }
  return result;
}

/**
 * Enrolls existing prospects (by id) in a campaign. Ids that are unknown,
 * deleted or belong to another workspace are skipped, and so is anyone who
 * already replied to us (see prior-replies.ts) unless `allowReplied` is set.
 */
export async function enrollProspects(
  db: SupabaseClient,
  workspaceId: string,
  campaignId: string,
  ids: string[],
  opts: { campaignChecked?: boolean; allowReplied?: boolean; wilbur?: SupabaseClient | null } = {},
): Promise<{ added: number; alreadyInCampaign: number; skipped: number; skippedReplied: number }> {
  if (!opts.campaignChecked) await assertCampaignOpen(db, workspaceId, campaignId);
  const requested = [...new Set(ids)];

  const rows: { id: string; linkedin_url_normalized: string | null; email: string | null }[] = [];
  for (const part of chunks(requested)) {
    rows.push(
      ...(check(
        await db.from("prospects").select("id, linkedin_url_normalized, email").eq("workspace_id", workspaceId).is("deleted_at", null).in("id", part),
      ) as typeof rows),
    );
  }
  const valid = rows.map((r) => r.id);
  const already = await enrolledIn(db, workspaceId, campaignId, valid);
  const fresh = rows.filter((r) => !already.has(r.id));
  const replied = opts.allowReplied
    ? new Map()
    : await findPriorReplies(db, fresh.map((r) => ({ prospectId: r.id, url: r.linkedin_url_normalized, email: r.email })), { wilbur: opts.wilbur });
  const add = fresh.filter((r) => !replied.has(r.id)).map((r) => r.id);
  let added = 0;
  for (const part of chunks(add)) {
    const rows = check(
      await db
        .from("campaign_prospects")
        .upsert(part.map((pid) => ({ workspace_id: workspaceId, campaign_id: campaignId, prospect_id: pid, status: "unassigned" })), {
          onConflict: "campaign_id,prospect_id",
          ignoreDuplicates: true,
        })
        .select("id"),
    ) as { id: string }[];
    added += rows.length;
  }
  return { added, alreadyInCampaign: already.size, skipped: requested.length - valid.length + (add.length - added), skippedReplied: replied.size };
}
