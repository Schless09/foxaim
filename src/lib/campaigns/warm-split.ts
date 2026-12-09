/**
 * Moving leads who are already 1st-degree connections of a teammate out of a
 * connection-request campaign and into a message-only campaign, where each
 * lead is pre-assigned to the teammate who knows them.
 *
 * `db` does the campaign writes (an RLS-bound user client in the app, the
 * service-role client in the API). `relationsDb` must be the service-role
 * client: it reads linkedin_relations and cancels queued sending jobs. Every
 * query is explicitly scoped to `workspaceId`.
 *
 * Only never-contacted enrollments leave the source campaign. The new campaign
 * is created as a draft, so nothing is sent until someone reviews and launches it.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { check, UserFacingError } from "@/lib/actions";
import type { Campaign, CampaignStep } from "@/lib/db/types";
import { STEP_TRACKS, stepsForTrack, type CampaignTriggers, type StepTrack } from "./triggers";
import { normalizeSenderRule } from "./step-senders";
import { findTeamConnections, leadsForProspects, pickConnectedSender, summarizeTeamConnections, type FirstDegreeSummary } from "./team-connections";

const IN_CHUNK = 100;
const NOT_CONTACTED = ["unassigned", "pending"];
export const DEFAULT_WARM_MESSAGE = "Hi {{first_name}}, hope all is well! I wanted to reach out because …";

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function warmCampaignName(sourceName: string) {
  const suffix = " · 1st connections";
  return sourceName.slice(0, 120 - suffix.length) + suffix;
}

type SourceStep = Pick<CampaignStep, "action" | "delay_minutes" | "body" | "subject" | "template_id"> & Partial<Pick<CampaignStep, "track" | "ai_mode" | "ai_instructions" | "position" | "sender_mode" | "sender_ids">>;

/**
 * The sequence for leads who are already connected. Main track: the source's
 * main sequence without connection requests, or, when the source starts its
 * "When they accept" steps on acceptance, those steps (that's what an accepted
 * lead gets). Reply and intent follow-ups keep their tracks; the "accept" and
 * "not accepted" tracks can't apply to someone already connected.
 */
export function warmSteps(source: SourceStep[], triggers: Partial<Pick<CampaignTriggers, "on_accept">> = {}) {
  // Main-sequence steps run for every sender, so accepted steps limited to some senders are left out.
  const accepted = stepsForTrack(source, "accepted").filter((s) => !s.sender_mode);
  const mainSource = triggers.on_accept === "branch" && accepted.length ? accepted : stepsForTrack(source, "main").filter((s) => s.action !== "connection_request");
  const main = mainSource.map((s, i) => ({ action: s.action, delay_minutes: i === 0 ? 0 : s.delay_minutes, body: s.body, subject: s.subject ?? null, template_id: s.template_id ?? null, track: "main" as StepTrack, ai_mode: s.ai_mode ?? null, ai_instructions: s.ai_instructions ?? null }));
  if (!main.some((s) => s.action === "message" || s.action === "email" || s.action === "inmail")) {
    main.push({ action: "message", delay_minutes: 0, body: DEFAULT_WARM_MESSAGE, subject: null, template_id: null, track: "main", ai_mode: null, ai_instructions: null });
  }
  const followUps = STEP_TRACKS.filter((t) => t !== "main" && t !== "accepted" && t !== "not_accepted").flatMap((t) =>
    stepsForTrack(source, t).map((s) => ({ action: s.action, delay_minutes: s.delay_minutes, body: s.body, subject: s.subject ?? null, template_id: s.template_id ?? null, track: t, ai_mode: s.ai_mode ?? null, ai_instructions: s.ai_instructions ?? null, ...normalizeSenderRule(s) })),
  );
  return [...main, ...followUps].map((s, position) => ({ ...s, position }));
}

export type WarmSplitResult = {
  dry_run: boolean;
  /** Target campaign (null if nothing needed moving, or on a dry run that would create one). */
  campaign: { id: string; name: string; status: string; created: boolean } | null;
  /** Name the new campaign would get (dry runs). */
  would_create: string | null;
  moved: number;
  removed_from_source: number;
  /** Connected leads that stayed put because they were already contacted in the source campaign. */
  already_contacted: number;
  /** Connected only to teammates who can't send right now (disconnected, paused, locked). */
  no_usable_teammate: number;
  first_degree: FirstDegreeSummary;
  assignments: { prospect_id: string; account_id: string }[];
};

export async function splitWarmLeads(
  db: SupabaseClient,
  relationsDb: SupabaseClient,
  args: {
    workspaceId: string;
    sourceCampaignId: string;
    prospectIds: string[];
    target?: { campaignId?: string; name?: string };
    createdBy?: string | null;
    dryRun?: boolean;
  },
): Promise<WarmSplitResult> {
  const { workspaceId, sourceCampaignId, dryRun = false } = args;
  const { data: src } = await db.from("campaigns").select("*").eq("id", sourceCampaignId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle();
  if (!src) throw new UserFacingError("Campaign not found");
  const source = src as Campaign;

  const senderRows = check(await db.from("campaign_senders").select("account_id").eq("campaign_id", source.id).eq("workspace_id", workspaceId)) as { account_id: string }[];
  const sourceSenders = new Set(senderRows.map((s) => s.account_id));

  const leads = await leadsForProspects(db, workspaceId, args.prospectIds);
  const tc = await findTeamConnections(relationsDb, workspaceId, leads);
  const summary = summarizeTeamConnections(tc, sourceSenders);
  const result: WarmSplitResult = {
    dry_run: dryRun, campaign: null, would_create: null, moved: 0, removed_from_source: 0, already_contacted: 0, no_usable_teammate: 0, first_degree: summary, assignments: [],
  };
  if (tc.matches.size === 0) return result;

  // Existing enrollments in the source campaign: only never-contacted ones may move.
  const enrolled = new Map<string, { id: string; movable: boolean }>();
  for (const part of chunks([...tc.matches.keys()])) {
    const rows = check(
      await db.from("campaign_prospects").select("id, prospect_id, status, current_step, invited_at").eq("workspace_id", workspaceId).eq("campaign_id", source.id).in("prospect_id", part),
    ) as { id: string; prospect_id: string; status: string; current_step: number; invited_at: string | null }[];
    for (const r of rows) enrolled.set(r.prospect_id, { id: r.id, movable: r.current_step === 0 && !r.invited_at && NOT_CONTACTED.includes(r.status) });
  }

  const load = new Map<string, number>();
  const assignments = new Map<string, string>();
  for (const [pid, accountIds] of tc.matches) {
    const e = enrolled.get(pid);
    if (e && !e.movable) {
      result.already_contacted++;
      continue;
    }
    const pick = pickConnectedSender(accountIds, tc.accounts, load, sourceSenders, tc.primaryAccountId);
    if (!pick) {
      result.no_usable_teammate++;
      continue;
    }
    assignments.set(pid, pick);
    load.set(pick, (load.get(pick) ?? 0) + 1);
  }
  result.assignments = [...assignments].map(([prospect_id, account_id]) => ({ prospect_id, account_id }));
  result.moved = assignments.size;
  result.removed_from_source = [...assignments.keys()].filter((p) => enrolled.has(p)).length;
  if (assignments.size === 0) return result;

  // Resolve (or plan) the target campaign.
  let target: { id: string; name: string; status: string; created: boolean } | null = null;
  if (args.target?.campaignId) {
    if (args.target.campaignId === source.id) throw new UserFacingError("Pick a different campaign for 1st-degree connections");
    const { data: t } = await db.from("campaigns").select("id, name, status").eq("id", args.target.campaignId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle();
    if (!t) throw new UserFacingError("Target campaign not found");
    if (t.status === "completed" || t.status === "archived") throw new UserFacingError("The target campaign is closed");
    const steps = check(await db.from("campaign_steps").select("action").eq("campaign_id", t.id)) as { action: string }[];
    if (steps.some((s) => s.action === "connection_request")) throw new UserFacingError("The target campaign sends connection requests; pick a message-only campaign or create a new one");
    target = { id: t.id as string, name: t.name as string, status: t.status as string, created: false };
  }
  if (dryRun) {
    result.campaign = target;
    result.would_create = target ? null : args.target?.name?.trim() || warmCampaignName(source.name);
    return result;
  }

  if (!target) {
    const name = (args.target?.name?.trim() || warmCampaignName(source.name)).slice(0, 120);
    const created = check(
      await db
        .from("campaigns")
        .insert({
          workspace_id: workspaceId,
          name,
          audience: source.audience,
          description: `Leads from “${source.name}” who are already 1st-degree connections of a teammate. Each is assigned to the teammate who knows them. Review the message, then launch.`,
          created_by: args.createdBy ?? null,
          status: "draft",
          assignment_mode: "round_robin",
          timezone: source.timezone,
          working_days: source.working_days,
          window_start: source.window_start,
          window_end: source.window_end,
          stop_on_reply: source.stop_on_reply,
          // Reply handling, mailbox and AI context carry over; acceptance triggers don't apply to connected leads.
          on_linkedin_reply: source.on_linkedin_reply,
          on_email_reply: source.on_email_reply,
          reply_routes: source.reply_routes ?? {},
          email_account_id: source.email_account_id ?? null,
          ai_brief: source.ai_brief ?? "",
          missing_variable_policy: source.missing_variable_policy,
          variable_fallbacks: source.variable_fallbacks,
        })
        .select("id, name, status")
        .single(),
    ) as { id: string; name: string; status: string };
    const sourceSteps = check(await db.from("campaign_steps").select("*").eq("campaign_id", source.id).order("position")) as CampaignStep[];
    check(await db.from("campaign_steps").insert(warmSteps(sourceSteps, source).map((s) => ({ ...s, workspace_id: workspaceId, campaign_id: created.id }))));
    target = { ...created, created: true };
  }

  // Every teammate who got leads must be a sender on the target campaign.
  const chosen = [...new Set(assignments.values())];
  const existingSenders = check(await db.from("campaign_senders").select("account_id").eq("campaign_id", target.id).eq("workspace_id", workspaceId)) as { account_id: string }[];
  const have = new Set(existingSenders.map((s) => s.account_id));
  const missing = chosen.filter((a) => !have.has(a));
  if (missing.length) check(await db.from("campaign_senders").insert(missing.map((account_id) => ({ workspace_id: workspaceId, campaign_id: target!.id, account_id }))));

  // Leave the source campaign (never-contacted only), cancelling anything queued.
  const leaving = [...assignments.keys()].map((p) => enrolled.get(p)?.id).filter((x): x is string => !!x);
  for (const part of chunks(leaving)) {
    await relationsDb.from("sending_jobs").update({ status: "cancelled", last_error: "moved to 1st-degree campaign", completed_at: new Date().toISOString() }).in("campaign_prospect_id", part).eq("status", "scheduled");
    check(await db.from("campaign_prospects").delete().eq("workspace_id", workspaceId).eq("campaign_id", source.id).eq("current_step", 0).in("status", NOT_CONTACTED).in("id", part));
  }

  // Enroll, pre-assigned to the connected teammate. Draft campaigns get their
  // start time on launch; active ones are due now.
  const nextAt = target.status === "active" ? new Date().toISOString() : null;
  const rows = [...assignments].map(([prospect_id, account_id]) => ({
    workspace_id: workspaceId, campaign_id: target!.id, prospect_id, assigned_account_id: account_id, status: "pending", connection_status: "connected", next_action_at: nextAt,
  }));
  for (const part of chunks(rows)) {
    check(await db.from("campaign_prospects").upsert(part, { onConflict: "campaign_id,prospect_id", ignoreDuplicates: true }));
  }
  result.campaign = target;
  return result;
}
