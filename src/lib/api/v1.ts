import "server-only";
/**
 * Public API v1 operations. Route handlers (/api/v1) and the MCP server both
 * call these, so behaviour is identical whichever way a client connects.
 *
 * `ctx.db` is the service-role client: every query is scoped to ctx.workspaceId.
 */
import { z } from "zod";
import { trackOf, triggersOf, type CampaignTriggers } from "@/lib/campaigns/triggers";
import { audit } from "@/lib/audit";
import { extractVariables, normalizeVariableKey, STANDARD_VARIABLES } from "@/lib/personalization";
import { buildImportPlan, type ColumnMapping } from "@/lib/prospects/csv-import";
import { findRecentContactsByUrl } from "@/lib/campaigns/recent-contact";
import { recentContactSentence, summarizeRecentContacts } from "@/lib/campaigns/recent-contact-summary";
import { enrollProspects, IngestError, ingestProspects, MAX_INGEST_BATCH, type IngestResult } from "@/lib/prospects/ingest";
import { describeTeammates, findTeamConnections, leadsForCandidates, summarizeTeamConnections } from "@/lib/campaigns/team-connections";
import { CAMPAIGN_AUDIENCES } from "@/lib/campaigns/audience";
import { splitWarmLeads, warmCampaignName, type WarmSplitResult } from "@/lib/campaigns/warm-split";
import { prospectVariables, renderStep } from "@/lib/engine/render";
import type { Campaign, CampaignStatus, CampaignStep, Prospect, StepAction } from "@/lib/db/types";
import type { ApiContext } from "./auth";
import { ApiError } from "./http";

type Ctx = Pick<ApiContext, "db" | "workspaceId" | "keyId" | "grantId" | "userId" | "client">;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSED: CampaignStatus[] = ["completed", "archived"];
const CAMPAIGN_STATUSES = ["draft", "active", "paused", "completed", "archived"] as const;

const notFound = () => new ApiError(404, "campaign_not_found", "Campaign not found");

function dbError(error: { message: string } | null) {
  if (error) throw new ApiError(500, "internal_error", "Database error");
}

/** Plain-language note on what happens to prospects added now. */
function sendingNote(status: CampaignStatus): string {
  switch (status) {
    case "active":
      return "Active: new prospects are assigned to a sender and start the sequence within the campaign's working hours.";
    case "draft":
      return "Draft: new prospects are queued and nothing is sent until someone launches the campaign in Recruitcha GTM.";
    case "paused":
      return "Paused: new prospects are queued and nothing is sent until the campaign is resumed in Recruitcha GTM.";
    default:
      return "Closed: this campaign no longer accepts prospects.";
  }
}

// ---------------------------------------------------------------------------
// GET /campaigns
// ---------------------------------------------------------------------------

export const listCampaignsQuery = z.object({
  status: z.enum(CAMPAIGN_STATUSES).optional().describe("Only return campaigns with this status"),
  audience: z.enum(CAMPAIGN_AUDIENCES).optional().describe("Only return recruiting campaigns (candidates) or business_development campaigns (hiring managers and potential clients)"),
  include_archived: z.boolean().optional().describe("Include archived campaigns (default false)"),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum number of campaigns (default 100)"),
});

export async function listCampaigns(ctx: Ctx, query: z.infer<typeof listCampaignsQuery>) {
  let q = ctx.db
    .from("campaigns")
    .select("id, name, description, status, audience, created_at, launched_at")
    .eq("workspace_id", ctx.workspaceId)
    .is("deleted_at", null);
  if (query.audience) q = q.eq("audience", query.audience);
  if (query.status) q = q.eq("status", query.status);
  else if (!query.include_archived) q = q.neq("status", "archived");
  const { data, error } = await q.order("created_at", { ascending: false }).limit(query.limit ?? 100);
  dbError(error);
  const rows = (data ?? []) as Pick<Campaign, "id" | "name" | "description" | "status" | "audience" | "created_at" | "launched_at">[];
  return {
    campaigns: rows.map((c) => ({ ...c, accepts_prospects: !CLOSED.includes(c.status) })),
  };
}

// ---------------------------------------------------------------------------
// GET /campaigns/:id
// ---------------------------------------------------------------------------

type StepRow = Pick<CampaignStep, "id" | "position" | "action" | "delay_minutes" | "body" | "subject"> & { track?: string | null; sender_mode?: "only" | "except" | null; sender_ids?: string[] | null };
type CampaignRow = Pick<
  Campaign,
  | "id" | "name" | "description" | "status" | "audience" | "timezone" | "working_days" | "window_start" | "window_end"
  | "stop_on_reply" | "missing_variable_policy" | "variable_fallbacks" | "created_at" | "launched_at"
> & Partial<CampaignTriggers>;

async function loadCampaign(ctx: Ctx, id: string) {
  if (!UUID_RE.test(id)) throw notFound();
  const { data, error } = await ctx.db
    .from("campaigns")
    .select("id, name, description, status, audience, timezone, working_days, window_start, window_end, stop_on_reply, missing_variable_policy, variable_fallbacks, created_at, launched_at, on_accept, on_not_accepted, invite_timeout_days, withdraw_on_timeout, withdraw_after_days, on_linkedin_reply, on_email_reply, reply_routes")
    .eq("id", id)
    .eq("workspace_id", ctx.workspaceId)
    .is("deleted_at", null)
    .maybeSingle();
  dbError(error);
  if (!data) throw notFound();
  const campaign = data as CampaignRow;

  const steps = await ctx.db
    .from("campaign_steps")
    .select("id, position, action, delay_minutes, body, subject, track, sender_mode, sender_ids")
    .eq("workspace_id", ctx.workspaceId)
    .eq("campaign_id", id)
    .order("position", { ascending: true });
  dbError(steps.error);
  return { campaign, steps: (steps.data ?? []) as StepRow[] };
}

export type CampaignVariables = {
  /** Every {{variable}} used in the sequence. */
  used: string[];
  /** Standard prospect fields among them (first_name, company, ...). */
  standard: string[];
  /** Custom fields among them: send these in `custom_fields`. */
  custom: string[];
  /** Variables a prospect must have or the engine skips them at send time. */
  required: string[];
  fallbacks: Record<string, string>;
  policy: "skip" | "fallback";
};

export function campaignVariables(campaign: Pick<Campaign, "missing_variable_policy" | "variable_fallbacks">, steps: Pick<StepRow, "body" | "subject">[]): CampaignVariables {
  const used = [...new Set(steps.flatMap((s) => [...extractVariables(s.body ?? ""), ...extractVariables(s.subject ?? "")]))].sort();
  const std = new Set<string>(STANDARD_VARIABLES);
  const fallbacks = campaign.variable_fallbacks ?? {};
  const hasFallback = (k: string) => campaign.missing_variable_policy === "fallback" && !!fallbacks[k]?.trim();
  return {
    used,
    standard: used.filter((v) => std.has(v)),
    custom: used.filter((v) => !std.has(v)),
    required: used.filter((v) => !hasFallback(v)),
    fallbacks,
    policy: campaign.missing_variable_policy,
  };
}

async function countRows(ctx: Ctx, table: string, campaignId: string) {
  const { count, error } = await ctx.db.from(table).select("id", { count: "exact", head: true }).eq("workspace_id", ctx.workspaceId).eq("campaign_id", campaignId);
  dbError(error);
  return count ?? 0;
}

export async function getCampaign(ctx: Ctx, id: string) {
  const { campaign, steps } = await loadCampaign(ctx, id);
  const [prospectCount, senderCount] = await Promise.all([countRows(ctx, "campaign_prospects", id), countRows(ctx, "campaign_senders", id)]);
  return {
    campaign: {
      id: campaign.id,
      name: campaign.name,
      description: campaign.description,
      status: campaign.status,
      audience: campaign.audience,
      accepts_prospects: !CLOSED.includes(campaign.status),
      sending: sendingNote(campaign.status),
      schedule: {
        timezone: campaign.timezone,
        working_days: campaign.working_days,
        window_start: campaign.window_start,
        window_end: campaign.window_end,
      },
      stop_on_reply: campaign.stop_on_reply,
      triggers: triggersOf(campaign),
      prospect_count: prospectCount,
      sender_count: senderCount,
      created_at: campaign.created_at,
      launched_at: campaign.launched_at,
    },
    variables: campaignVariables(campaign, steps),
    steps: steps.map((s) => ({
      track: trackOf(s),
      position: s.position,
      action: s.action as StepAction,
      delay_minutes: s.delay_minutes,
      subject: s.subject,
      body: s.body,
      // Null: the step runs for every sender. Otherwise only for (or for all but) these LinkedIn accounts.
      senders: s.sender_mode && s.sender_ids?.length ? { mode: s.sender_mode, account_ids: s.sender_ids } : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// POST /campaigns/:id/prospects
// ---------------------------------------------------------------------------

const optionalText = (max: number) => z.string().max(max).nullish();

export const prospectInput = z.object({
  linkedin_url: z
    .string()
    .min(1, "linkedin_url is required")
    .max(500)
    .describe("LinkedIn profile URL, e.g. https://www.linkedin.com/in/jane-doe (Sales Navigator lead URLs also work)"),
  first_name: optionalText(200),
  last_name: optionalText(200),
  company: optionalText(200),
  job_title: optionalText(200),
  email: optionalText(320),
  custom_fields: z
    .record(z.string().min(1).max(64), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]))
    .optional()
    .refine((o) => !o || Object.keys(o).length <= 50, "At most 50 custom fields per prospect")
    .describe('Values for custom variables used in the campaign\'s messages, e.g. {"pain_point": "hiring"}'),
});

export const addProspectsBody = z.object({
  prospects: z.array(prospectInput).min(1, "Send at least one prospect").max(MAX_INGEST_BATCH, `At most ${MAX_INGEST_BATCH} prospects per request`),
  dry_run: z.boolean().optional().describe("Preview only: nothing is saved. Defaults to false on the REST API and true over MCP."),
  tag: z.string().trim().min(1).max(40).optional().describe("Tag to apply to every prospect, e.g. 'From Claude'"),
  first_degree: z
    .enum(["keep", "split", "skip"])
    .optional()
    .describe(
      "Leads who are already 1st-degree LinkedIn connections of a teammate. keep (default): add them here, assigned to the connected teammate when that teammate is a sender. split: move them into a separate message-only draft campaign, each assigned to the teammate who knows them (the workspace's primary sender first). skip: leave them out.",
    ),
  split_campaign_id: z.string().uuid().optional().describe("With first_degree=split: an existing message-only campaign to use instead of creating a new one"),
  split_campaign_name: z.string().trim().min(1).max(120).optional().describe("With first_degree=split: name for the new campaign (default '<campaign> · 1st connections')"),
});

export type AddProspectsInput = z.input<typeof addProspectsBody>;

const STANDARD_INPUT = ["linkedin_url", "first_name", "last_name", "company", "job_title", "email"] as const;

/** Turns API prospects into rows + mapping for the shared CSV validation pipeline. */
function toImportRows(prospects: z.infer<typeof prospectInput>[]) {
  const mapping: ColumnMapping = Object.fromEntries(STANDARD_INPUT.map((f) => [f, f]));
  const rows = prospects.map((p) => {
    const row: Record<string, string> = {};
    for (const f of STANDARD_INPUT) if (p[f] != null) row[f] = String(p[f]);
    for (const [k, v] of Object.entries(p.custom_fields ?? {})) {
      const key = normalizeVariableKey(k);
      if (!key || v === null || v === undefined) continue;
      row[`custom:${key}`] = String(v);
      mapping[`custom:${key}`] = `custom:${key}`;
    }
    return row;
  });
  return { rows, mapping };
}

export async function addProspectsToCampaign(ctx: Ctx, campaignId: string, input: z.infer<typeof addProspectsBody>) {
  const dryRun = input.dry_run === true;
  const { campaign, steps } = await loadCampaign(ctx, campaignId);
  if (CLOSED.includes(campaign.status)) throw new IngestError("campaign_closed", "Cannot add prospects to a completed or archived campaign");

  const { rows, mapping } = toImportRows(input.prospects);
  const plan = buildImportPlan(rows, mapping);
  // buildImportPlan numbers rows like a CSV (header = row 1); convert to array indexes.
  const errors = plan.errors.map((e) => ({ index: e.row - 2, linkedin_url: input.prospects[e.row - 2]?.linkedin_url ?? null, error: e.error }));
  const duplicates = plan.duplicatesInFile.map((d) => ({ index: d.row - 2, linkedin_url: d.linkedin_url }));

  // Personalization check, based on the data sent in this request.
  const vars = campaignVariables(campaign, steps);
  const missing = plan.valid
    .map((c) => {
      const pv: Record<string, unknown> = { ...c, ...c.custom };
      const absent = vars.required.filter((v) => !String(pv[v] ?? "").trim());
      return absent.length ? { linkedin_url: c.linkedin_url_normalized, missing: absent } : null;
    })
    .filter((x): x is { linkedin_url: string; missing: string[] } => x !== null);

  // Team connection check: which of these leads already know someone on the team?
  const senderRows = await ctx.db.from("campaign_senders").select("account_id").eq("workspace_id", ctx.workspaceId).eq("campaign_id", campaign.id);
  dbError(senderRows.error);
  const campaignSenders = (senderRows.data ?? []).map((r) => r.account_id as string);
  const tc = await findTeamConnections(ctx.db, ctx.workspaceId, await leadsForCandidates(ctx.db, ctx.workspaceId, plan.valid));
  const firstDegree = summarizeTeamConnections(tc, campaignSenders);
  // Contact cooldown: leads another sender account reached recently.
  const recent = await findRecentContactsByUrl(ctx.db, ctx.workspaceId, plan.valid.map((c) => c.linkedin_url_normalized));
  const recentSummary = summarizeRecentContacts(recent.days, recent.matches, campaignSenders);
  const mode = input.first_degree ?? "keep";
  const warm = mode === "keep" ? [] : plan.valid.filter((c) => tc.matches.has(c.linkedin_url_normalized));
  const warmUrls = new Set(warm.map((c) => c.linkedin_url_normalized));
  const cold = plan.valid.filter((c) => !warmUrls.has(c.linkedin_url_normalized));
  const source = ctx.client === "unknown" ? "api" : `api:${ctx.client}`.slice(0, 64);

  let result: IngestResult = { created: 0, existing: 0, addedToCampaign: 0, alreadyInCampaign: 0, skippedReplied: 0, prospectIds: [] };
  if (cold.length) {
    result = await ingestProspects(ctx.db, cold, { workspaceId: ctx.workspaceId, campaignId: campaign.id, tagName: input.tag, source, dryRun });
  }
  let split: Pick<WarmSplitResult, "campaign" | "would_create" | "moved" | "removed_from_source" | "already_contacted" | "no_usable_teammate"> | null = null;
  if (mode === "split" && warm.length) {
    if (dryRun) {
      const w = await ingestProspects(ctx.db, warm, { workspaceId: ctx.workspaceId, tagName: input.tag, source, dryRun: true });
      result.created += w.created;
      result.existing += w.existing;
      split = {
        campaign: null,
        would_create: input.split_campaign_id ? null : input.split_campaign_name ?? warmCampaignName(campaign.name),
        moved: warm.length,
        removed_from_source: 0,
        already_contacted: 0,
        no_usable_teammate: 0,
      };
    } else {
      const w = await ingestProspects(ctx.db, warm, { workspaceId: ctx.workspaceId, tagName: input.tag, source });
      result.created += w.created;
      result.existing += w.existing;
      const r = await splitWarmLeads(ctx.db, ctx.db, {
        workspaceId: ctx.workspaceId,
        sourceCampaignId: campaign.id,
        prospectIds: w.prospectIds,
        target: { campaignId: input.split_campaign_id, name: input.split_campaign_name },
        createdBy: ctx.userId,
      });
      split = r;
      // Connected only to teammates who can't send right now: fall back to this campaign.
      const moved = new Set(r.assignments.map((a) => a.prospect_id));
      const fallback = w.prospectIds.filter((id) => !moved.has(id));
      if (fallback.length) {
        const e = await enrollProspects(ctx.db, ctx.workspaceId, campaign.id, fallback, { campaignChecked: true });
        result.addedToCampaign += e.added;
        result.alreadyInCampaign += e.alreadyInCampaign;
        result.skippedReplied += e.skippedReplied;
      }
    }
  }

  // Preview the first personalized message for the first valid prospect.
  let preview: { action: StepAction; message: string | null; error?: string } | null = null;
  const firstMessageStep = steps.find((s) => s.action !== "profile_visit" && s.action !== "handoff" && s.action !== "instantly" && s.body.trim());
  if (dryRun && firstMessageStep && plan.valid[0]) {
    const c = plan.valid[0];
    const r = renderStep({
      step: firstMessageStep,
      campaign,
      campaignProspectId: "preview",
      vars: prospectVariables(c as unknown as Prospect, c.custom),
    });
    preview = r.ok ? { action: firstMessageStep.action as StepAction, message: r.message } : { action: firstMessageStep.action as StepAction, message: null, error: r.error };
  }

  const summary = {
    received: input.prospects.length,
    valid: plan.valid.length,
    invalid: errors.length,
    duplicates_in_request: duplicates.length,
    created: result.created,
    existing: result.existing,
    added_to_campaign: result.addedToCampaign,
    already_in_campaign: result.alreadyInCampaign,
    skipped_already_replied: result.skippedReplied,
    missing_variables: missing.length,
    first_degree: firstDegree.count,
    recently_contacted: recentSummary.count,
  };

  const viaOthers = firstDegree.count - firstDegree.connected_to_campaign_sender;
  const firstDegreeReport = {
    ...firstDegree,
    mode,
    handled: mode === "keep" ? "kept in this campaign" : mode === "skip" ? "skipped (not added)" : "moved to a separate message campaign",
    prospects: plan.valid
      .filter((c) => tc.matches.has(c.linkedin_url_normalized))
      .slice(0, 100)
      .map((c) => ({ linkedin_url: c.linkedin_url_normalized, connected_to: tc.matches.get(c.linkedin_url_normalized)!.map((id) => tc.accounts.get(id)?.name ?? "LinkedIn account") })),
    suggestion:
      firstDegree.count === 0
        ? null
        : mode === "keep"
          ? `${firstDegree.count} of these leads are already 1st-degree connections (${describeTeammates(firstDegree)}). ` +
            (viaOthers > 0
              ? `${viaOthers} are connected only to teammates who aren't senders on this campaign, so they'd get a cold connection request from someone else. `
              : "They'll be assigned to the connected sender and skip the invite step. ") +
            `Ask the user whether to move them into a separate message-only campaign sent by the connected teammate (first_degree: "split"), skip them ("skip"), or keep them here.`
          : null,
  };

  // Audit real changes only: a retry that adds nothing is not logged.
  if (!dryRun && (result.created > 0 || result.addedToCampaign > 0 || (split?.moved ?? 0) > 0)) {
    await audit({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      apiKeyId: ctx.keyId,
      oauthGrantId: ctx.grantId,
      action: "prospects.added_via_api",
      entityType: "campaign",
      entityId: campaign.id,
      metadata: { client: ctx.client, ...summary, first_degree_mode: mode, ...(split?.campaign ? { split_campaign_id: split.campaign.id, split_moved: split.moved } : {}) },
    });
  }

  return {
    dry_run: dryRun,
    campaign: { id: campaign.id, name: campaign.name, status: campaign.status, sending: sendingNote(campaign.status) },
    summary,
    first_degree: firstDegreeReport,
    recently_contacted: {
      ...recentSummary,
      prospects: [...recent.matches].slice(0, 100).map(([url, m]) => ({ linkedin_url: url, contacted_by: m.name, at: m.at, is_campaign_sender: campaignSenders.includes(m.accountId) })),
      suggestion: recentContactSentence(recentSummary),
    },
    ...(split ? { split } : {}),
    errors,
    duplicates,
    missing_variables: missing.slice(0, 100),
    ...(dryRun ? { preview } : {}),
  };
}

// ---------------------------------------------------------------------------
// GET /me
// ---------------------------------------------------------------------------

export async function whoAmI(ctx: Ctx & Pick<ApiContext, "role" | "scopes">) {
  const { data, error } = await ctx.db.from("workspaces").select("id, name").eq("id", ctx.workspaceId).maybeSingle();
  dbError(error);
  return {
    workspace: data ?? { id: ctx.workspaceId, name: null },
    key: { id: ctx.keyId, oauth_grant_id: ctx.grantId, scopes: ctx.scopes },
    acting_as: { user_id: ctx.userId, role: ctx.role },
    client: ctx.client,
  };
}
