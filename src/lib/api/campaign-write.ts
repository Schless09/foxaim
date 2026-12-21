import "server-only";
/**
 * Public API: creating draft campaigns and writing their sequences
 * (campaigns:write). Launching a campaign is never possible here: a human does
 * that in the app. Sequences can only be written while a campaign is a draft,
 * so nothing an API client writes is sent before someone reviews and launches it.
 *
 * `ctx.db` is the service-role client: every query is scoped to ctx.workspaceId.
 */
import { z } from "zod";
import { audit } from "@/lib/audit";
import { CAMPAIGN_AUDIENCES } from "@/lib/campaigns/audience";
import { issueLabel, validateCampaign, type SequenceIssue, type StepInput } from "@/lib/campaigns/sequence";
import { orderByTrack, STEP_TRACKS, triggersOf, type CampaignTriggers, type StepTrack } from "@/lib/campaigns/triggers";
import { insertCampaign, persistCampaignSteps } from "@/lib/campaigns/write";
import { CONNECTION_NOTE_MAX, renderStep } from "@/lib/engine/render";
import { extractVariables, STANDARD_VARIABLES } from "@/lib/personalization";
import type { Campaign, StepAction } from "@/lib/db/types";
import type { ApiContext } from "./auth";
import { ApiError } from "./http";
import { getCampaign } from "./v1";

type Ctx = Pick<ApiContext, "db" | "workspaceId" | "keyId" | "grantId" | "userId" | "client">;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** LinkedIn's note limit for free accounts; paid accounts allow CONNECTION_NOTE_MAX. */
const FREE_NOTE_MAX = 200;

/** Step types an API client can write. Hand-offs and Instantly steps link other campaigns and integrations: set those up in the app. */
export const API_STEP_ACTIONS = ["connection_request", "message", "profile_visit", "inmail", "email"] as const;

export const apiStepInput = z.object({
  action: z
    .enum(API_STEP_ACTIONS)
    .describe("connection_request (body is the optional note), message (needs a LinkedIn connection), profile_visit (no body), inmail (needs subject), email (needs subject and the campaign's email account)"),
  delay_minutes: z.number().int().min(0).max(525600).describe("Wait after the previous step on the same track, in minutes (1440 = 1 day). The first step is usually 0"),
  body: z
    .string()
    .max(8000)
    .describe("Message text. Variables in double braces: {{first_name}}, {{last_name}}, {{company}}, {{job_title}} or a custom field like {{pain_point}}. Spintax: {SPIN}Hi|Hey{ENDSPIN}. Empty for profile_visit or a connection request without a note"),
  subject: z.string().max(200).nullish().describe("Subject for inmail and email steps"),
  track: z
    .enum(STEP_TRACKS)
    .optional()
    .describe("Which part of the campaign the step belongs to: main (default, the sequence every prospect starts) or a trigger track such as accepted or linkedin_reply, which only runs when that trigger is set to branch"),
});

export const apiTriggersInput = z
  .object({
    on_accept: z.enum(["continue", "branch"]).optional().describe("When a connection request is accepted: continue the main sequence (default) or branch to the 'accepted' track"),
    on_not_accepted: z.enum(["stop", "branch"]).optional().describe("When the invitation times out: stop (default) or branch to the 'not_accepted' track"),
    invite_timeout_days: z.number().int().min(1).max(90).optional().describe("Days before an unanswered invitation times out (default 10)"),
    on_linkedin_reply: z.enum(["stop", "continue", "branch"]).optional().describe("When they reply on LinkedIn: stop the sequence (default), continue, or branch"),
    on_email_reply: z.enum(["stop", "continue", "branch"]).optional().describe("When they reply by email: stop (default), continue, or branch"),
  })
  .describe("Trigger settings. Anything left out keeps its current value");

export const createCampaignInput = z.object({
  name: z.string().trim().min(1).max(120).describe("Campaign name, e.g. 'Atlas | Founding Head of Engineering'"),
  audience: z.enum(CAMPAIGN_AUDIENCES).describe("recruiting (candidates) or business_development (hiring managers and potential clients)"),
  description: z.string().max(1000).nullish().describe("Optional internal description"),
  steps: z
    .array(apiStepInput)
    .min(1)
    .max(60)
    .optional()
    .describe("The sequence, in order. Left out: the campaign starts with a short starter sequence (a connection request, then a thank-you message a day after acceptance) to replace with save_campaign_steps"),
  triggers: apiTriggersInput.optional(),
});

export const saveStepsInput = z.object({
  steps: z.array(apiStepInput).min(1).max(60).describe("The whole sequence, in order. It replaces every current step"),
  triggers: apiTriggersInput.optional(),
  dry_run: z.boolean().optional().describe("Validate and preview without saving (MCP default true; REST default false)"),
});

type ApiStep = z.infer<typeof apiStepInput>;
type CampaignRow = Pick<Campaign, "id" | "workspace_id" | "name" | "status" | "missing_variable_policy" | "variable_fallbacks"> & Partial<CampaignTriggers>;

const SAMPLE_PROSPECT = { first_name: "Alex", last_name: "Rivera", company: "Acme", job_title: "Software Engineer", linkedin_url: "https://www.linkedin.com/in/alex-rivera" };

function toSteps(input: ApiStep[]): (StepInput & { track: StepTrack })[] {
  return orderByTrack(input.map((s) => ({ action: s.action as StepAction, delay_minutes: s.delay_minutes, body: s.body, subject: s.subject ?? null, track: s.track ?? "main" })));
}

function mergeTriggers(current: CampaignTriggers, input: z.infer<typeof apiTriggersInput> | undefined): CampaignTriggers {
  if (!input) return current;
  const defined = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  return { ...current, ...defined };
}

/** Validation issues plus a rendered preview of every step for a sample prospect. */
function review(campaign: Pick<Campaign, "missing_variable_policy" | "variable_fallbacks">, steps: (StepInput & { track: StepTrack })[], triggers: CampaignTriggers) {
  const issues: SequenceIssue[] = validateCampaign(steps, triggers, { anySenderCanInmail: true });
  // Custom fields show as [field_name] in the preview, so every variable renders.
  const std = new Set<string>(STANDARD_VARIABLES);
  const custom = Object.fromEntries(steps.flatMap((s) => [...extractVariables(s.body), ...extractVariables(s.subject ?? "")]).filter((k) => !std.has(k)).map((k) => [k, `[${k}]`]));
  const vars = { ...SAMPLE_PROSPECT, custom };
  const preview = steps.map((s, i) => {
    const r = renderStep({ step: { id: `preview-${i}`, action: s.action, body: s.body, subject: s.subject ?? null }, campaign, campaignProspectId: "preview", vars });
    const out: Record<string, unknown> = { track: s.track, action: s.action, delay_minutes: s.delay_minutes };
    if (r.ok) {
      if (r.subject) out.subject = r.subject;
      out.message = r.message;
      if (s.action === "connection_request" && r.message && r.message.length > FREE_NOTE_MAX) {
        issues.push({ step: i + 1, track: s.track, level: "warning", message: `The note is about ${r.message.length} characters. LinkedIn allows ${FREE_NOTE_MAX} on free accounts (${CONNECTION_NOTE_MAX} on paid ones).` });
      }
    } else out.error = r.error;
    return out;
  });
  const errors = issues.filter((x) => x.level === "error").map(issueLabel);
  const warnings = issues.filter((x) => x.level === "warning").map(issueLabel);
  return { errors, warnings, preview };
}

async function loadDraft(ctx: Ctx, id: string): Promise<CampaignRow> {
  if (!UUID_RE.test(id)) throw new ApiError(404, "campaign_not_found", "Campaign not found");
  const { data, error } = await ctx.db
    .from("campaigns")
    .select("id, workspace_id, name, status, missing_variable_policy, variable_fallbacks, on_accept, on_not_accepted, invite_timeout_days, withdraw_on_timeout, withdraw_after_days, on_linkedin_reply, on_email_reply, reply_routes")
    .eq("id", id)
    .eq("workspace_id", ctx.workspaceId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new ApiError(500, "internal_error", "Database error");
  if (!data) throw new ApiError(404, "campaign_not_found", "Campaign not found");
  const campaign = data as CampaignRow;
  if (campaign.status !== "draft") {
    throw new ApiError(409, "campaign_not_draft", "Only draft campaigns can have their sequence changed through the API. Edit a launched campaign's messages in Recruitcha GTM.");
  }
  return campaign;
}

const NEXT_STEPS = "The campaign is a draft: nothing is sent. Add prospects with add_prospects_to_campaign, then someone launches it in Recruitcha GTM after choosing its sender accounts.";

// ---------------------------------------------------------------------------
// POST /campaigns
// ---------------------------------------------------------------------------

export async function createCampaignViaApi(ctx: Ctx, input: z.infer<typeof createCampaignInput>) {
  let steps: (StepInput & { track: StepTrack })[] | null = null;
  let triggers: CampaignTriggers | null = null;
  let warnings: string[] = [];
  if (input.steps) {
    steps = toSteps(input.steps);
    triggers = mergeTriggers(triggersOf(null), input.triggers);
    const checked = review({ missing_variable_policy: "skip", variable_fallbacks: {} }, steps, triggers);
    if (checked.errors.length) throw new ApiError(400, "validation_error", `The sequence isn't valid: ${checked.errors.join(" ")}`, { errors: checked.errors });
    warnings = checked.warnings;
  }

  const { id } = await insertCampaign(ctx.db, { workspaceId: ctx.workspaceId, userId: ctx.userId, name: input.name, audience: input.audience, description: input.description ?? null });
  if (steps && triggers) await persistCampaignSteps(ctx.db, { id, workspace_id: ctx.workspaceId, status: "draft" }, steps, triggers);
  else if (input.triggers) {
    const t = mergeTriggers(triggersOf(null), input.triggers);
    const { error } = await ctx.db.from("campaigns").update({ ...t, stop_on_reply: t.on_linkedin_reply !== "continue" }).eq("id", id).eq("workspace_id", ctx.workspaceId);
    if (error) throw new ApiError(500, "internal_error", "Database error");
  }

  await audit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    apiKeyId: ctx.keyId,
    oauthGrantId: ctx.grantId,
    action: "campaign.created_via_api",
    entityType: "campaign",
    entityId: id,
    metadata: { client: ctx.client, audience: input.audience, steps: steps?.length ?? null },
  });

  return { ...(await getCampaign(ctx, id)), warnings, next: NEXT_STEPS };
}

// ---------------------------------------------------------------------------
// PUT /campaigns/:id/steps
// ---------------------------------------------------------------------------

export async function saveCampaignStepsViaApi(ctx: Ctx, campaignId: string, input: z.infer<typeof saveStepsInput>) {
  const campaign = await loadDraft(ctx, campaignId);
  const steps = toSteps(input.steps);
  const triggers = mergeTriggers(triggersOf(campaign), input.triggers);
  const { errors, warnings, preview } = review(campaign, steps, triggers);
  const dryRun = input.dry_run ?? false;

  if (dryRun) {
    return { dry_run: true, campaign: { id: campaign.id, name: campaign.name, status: campaign.status }, valid: errors.length === 0, errors, warnings, triggers, preview, next: errors.length ? "Fix the errors, then dry-run again." : "Call again with dry_run=false to save this sequence." };
  }
  if (errors.length) throw new ApiError(400, "validation_error", `The sequence isn't valid: ${errors.join(" ")}`, { errors });

  await persistCampaignSteps(ctx.db, campaign, steps, triggers);
  await audit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    apiKeyId: ctx.keyId,
    oauthGrantId: ctx.grantId,
    action: "campaign.steps_saved_via_api",
    entityType: "campaign",
    entityId: campaign.id,
    metadata: { client: ctx.client, steps: steps.length },
  });

  return { dry_run: false, ...(await getCampaign(ctx, campaign.id)), warnings, preview, next: NEXT_STEPS };
}
