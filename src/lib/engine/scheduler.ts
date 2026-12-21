import "server-only";
/**
 * Campaign scheduler. Turns due campaign prospects into sending_jobs.
 * It never sends anything itself: jobs are executed by the executor after
 * passing the safety gate. Separation means multiple campaigns sharing one
 * LinkedIn account are throttled together by the account-level gate.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";
import { roundRobinAssign } from "@/lib/campaigns/assignment";
import { findRecentContacts } from "@/lib/campaigns/recent-contact";
import { rebalanceLeads } from "@/lib/campaigns/rebalance";
import { stepsForTrack, trackOf, triggersOf, waitsForConnection, anyBranch, TRIGGER_GRACE_DAYS, NO_EMAIL_ACCOUNT } from "@/lib/campaigns/triggers";
import { nextStepIndex } from "@/lib/campaigns/step-senders";
import { applyInviteTimeouts, queueInviteWithdrawals } from "@/lib/campaigns/transitions";
import { draftForStep, MAX_DRAFTS_PER_TICK, notifyDraftsWaiting } from "@/lib/campaigns/drafts";
import { drafterMode } from "@/lib/ai/drafter";
import { limitResearch } from "@/lib/intel/company";
import { normalizeEmail } from "@/lib/email/address";
import { findTeamConnections } from "@/lib/campaigns/team-connections";
import { outreachRest, restNote } from "@/lib/people/policy";

const AI_ACTIONS: readonly string[] = ["message", "inmail", "email"];
/** Steps that reach the person: held back while they rest (lib/people/policy). */
const CONTACT_ACTIONS: readonly string[] = ["connection_request", "message", "inmail", "email"];
import { isWithinWindow } from "./window";
import { prospectVariables, renderStep } from "./render";
import { needsProfileNames } from "./profile-names";
import { queueHandoff } from "@/lib/handoffs";
import { pushToInstantly } from "@/lib/instantly/enroll";

const MAX_NEW_JOBS_PER_ACCOUNT_PER_TICK = 3;
/** Instantly allows ~20 calls a minute per key: keep each tick well under that. */
export const MAX_INSTANTLY_PUSHES_PER_TICK = 10;
/** Steps that never touch LinkedIn: they run for any sender, at any hour. */
const OFFLINE_ACTIONS: readonly string[] = ["handoff", "instantly"];
export { NO_EMAIL_ACCOUNT };

export async function scheduleCampaigns(now = new Date()) {
  const admin = createAdminClient();
  const { data: campaigns } = await admin.from("campaigns").select("*").eq("status", "active").is("deleted_at", null);
  const stats = { campaigns: 0, jobs: 0, completed: 0 };
  const budget: TickBudget = { drafts: MAX_DRAFTS_PER_TICK, instantly: MAX_INSTANTLY_PUSHES_PER_TICK };
  // Company research is a slow web search: at most one per tick, so the tick ends in time.
  limitResearch(MAX_COMPANY_RESEARCH_PER_TICK);
  try {
    await scheduleEach(campaigns as Campaign[] | null, now, budget, stats);
  } finally {
    limitResearch(null);
  }
  return stats;
}

/** Companies researched (web search) per engine tick. */
export const MAX_COMPANY_RESEARCH_PER_TICK = 1;

async function scheduleEach(campaigns: Campaign[] | null, now: Date, budget: TickBudget, stats: { campaigns: number; jobs: number; completed: number }) {
  for (const c of (campaigns ?? []) as Campaign[]) {
    try {
      if (c.end_at && Date.parse(c.end_at) <= now.getTime()) {
        await completeCampaign(c, "end date reached");
        stats.completed++;
        continue;
      }
      if (c.start_at && Date.parse(c.start_at) > now.getTime()) continue;
      stats.campaigns++;
      stats.jobs += await scheduleCampaign(c, now, budget);
      if (await maybeComplete(c)) stats.completed++;
    } catch (e) {
      logger.error("scheduler.campaign_failed", { campaign: c.id, error: (e as Error).message });
    }
  }
  return stats;
}

export async function eligibleSenders(campaign: Pick<Campaign, "id" | "workspace_id">) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("campaign_senders")
    .select("account_id, is_paused, linkedin_accounts!inner(id, status, is_paused, is_locked, deleted_at, workspace_id)")
    .eq("campaign_id", campaign.id)
    .eq("workspace_id", campaign.workspace_id);
  return (data ?? []).map((s) => {
    const a = s.linkedin_accounts as unknown as { status: string; is_paused: boolean; is_locked: boolean; deleted_at: string | null; workspace_id: string };
    return {
      accountId: s.account_id as string,
      eligible: !s.is_paused && a.status === "running" && !a.is_paused && !a.is_locked && !a.deleted_at && a.workspace_id === campaign.workspace_id,
    };
  });
}

/** Round-robin assignment for prospects that don't have a sender yet. Never reassigns. */
export async function assignUnassigned(campaign: Pick<Campaign, "id" | "workspace_id" | "assignment_mode">) {
  if (campaign.assignment_mode !== "round_robin") return 0;
  const admin = createAdminClient();
  const senders = await eligibleSenders(campaign);
  if (!senders.some((s) => s.eligible)) return 0;
  const { data: unassigned } = await admin
    .from("campaign_prospects")
    .select("id, prospect_id, prospects(provider_id, public_identifier)")
    .eq("campaign_id", campaign.id)
    .is("assigned_account_id", null)
    .in("status", ["pending", "unassigned"])
    .limit(1000);
  if (!unassigned?.length) return 0;
  const { data: loads } = await admin
    .from("campaign_prospects")
    .select("assigned_account_id")
    .eq("campaign_id", campaign.id)
    .not("assigned_account_id", "is", null)
    .in("status", ["pending", "in_progress", "waiting_connection"]);
  const loadMap = new Map<string, number>();
  for (const l of loads ?? []) loadMap.set(l.assigned_account_id as string, (loadMap.get(l.assigned_account_id as string) ?? 0) + 1);
  const { data: settings } = await admin.from("account_settings").select("account_id, daily_action_limit").in("account_id", senders.map((s) => s.accountId));
  const cap = new Map((settings ?? []).map((s) => [s.account_id as string, s.daily_action_limit as number]));
  // Prefer a sender who is already connected to the prospect.
  let connectedTo = new Map<string, string[]>();
  let primaryAccountId: string | null = null;
  try {
    const tc = await findTeamConnections(
      admin,
      campaign.workspace_id,
      unassigned.map((u) => {
        const p = u.prospects as unknown as { provider_id: string | null; public_identifier: string | null } | null;
        return { key: u.id as string, providerId: p?.provider_id, publicIdentifier: p?.public_identifier };
      }),
    );
    connectedTo = tc.matches;
    primaryAccountId = tc.primaryAccountId;
  } catch (e) {
    logger.warn("scheduler.team_connections_failed", { campaign: campaign.id, error: (e as Error).message });
  }
  // A person another sender contacted within the cooldown goes to that same
  // sender; any other account would be blocked by the contact check.
  try {
    const recent = await findRecentContacts(admin, campaign.workspace_id, unassigned.map((u) => u.prospect_id as string));
    const eligible = new Set(senders.filter((s) => s.eligible).map((s) => s.accountId));
    for (const u of unassigned) {
      const r = recent.matches.get(u.prospect_id as string);
      if (r && eligible.has(r.accountId)) connectedTo.set(u.id as string, [r.accountId]);
    }
  } catch (e) {
    logger.warn("scheduler.recent_contacts_failed", { campaign: campaign.id, error: (e as Error).message });
  }
  const assignment = roundRobinAssign(
    unassigned.map((u) => u.id as string),
    senders.map((s) => ({ ...s, currentLoad: loadMap.get(s.accountId) ?? 0, dailyCapacity: cap.get(s.accountId) ?? 1 })),
    connectedTo,
    primaryAccountId,
  );
  const byAccount = new Map<string, string[]>();
  for (const [cp, acc] of assignment) byAccount.set(acc, [...(byAccount.get(acc) ?? []), cp]);
  for (const [acc, ids] of byAccount) {
    await admin.from("campaign_prospects").update({ assigned_account_id: acc, status: "pending", next_action_at: new Date().toISOString() }).in("id", ids).is("assigned_account_id", null);
  }
  return assignment.size;
}

/**
 * Spread the leads nobody has contacted yet evenly across the campaign's
 * eligible senders (see rebalanceLeads). Called when senders are added or removed.
 */
export async function rebalanceUncontacted(campaign: Pick<Campaign, "id" | "workspace_id" | "assignment_mode" | "status">): Promise<number> {
  if (campaign.assignment_mode !== "round_robin" || !["active", "paused"].includes(campaign.status)) return 0;
  const eligible = (await eligibleSenders(campaign)).filter((s) => s.eligible).map((s) => s.accountId);
  const { moved } = await rebalanceLeads(createAdminClient(), campaign, eligible);
  if (moved) logger.info("scheduler.rebalanced", { campaign: campaign.id, moved, senders: eligible.length });
  return moved;
}

/** Shared across campaigns in one tick: AI drafting calls a model, so it's capped. */
type TickBudget = { drafts: number; instantly: number };

async function scheduleCampaign(c: Campaign, now: Date, budget: TickBudget): Promise<number> {
  const admin = createAdminClient();
  await assignUnassigned(c);
  // Invitations not accepted in time: end the sequence or start the "not accepted" steps.
  await applyInviteTimeouts(c, now);
  // ...and withdraw those invitations from LinkedIn (a job, so it goes through the safety gate).
  await queueInviteWithdrawals(c, now);

  const { data: stepRows } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.id).order("position");
  const steps = (stepRows ?? []) as CampaignStep[];
  if (steps.length === 0) return 0;
  // Hand-offs and Instantly steps don't touch LinkedIn, so they run outside working hours too.
  await runDueOfflineSteps(c, steps, now, budget);
  if (!isWithinWindow(now, c)) return 0;

  const senders = (await eligibleSenders(c)).filter((s) => s.eligible).map((s) => s.accountId);
  if (senders.length === 0) return 0;

  let created = 0;
  for (const accountId of senders) {
    const { data: due } = await admin
      .from("campaign_prospects")
      .select("*")
      .eq("campaign_id", c.id)
      .eq("assigned_account_id", accountId)
      .in("status", ["pending", "in_progress"])
      .lte("next_action_at", now.toISOString())
      .order("next_action_at")
      .limit(MAX_NEW_JOBS_PER_ACCOUNT_PER_TICK);
    for (const cp of (due ?? []) as CampaignProspect[]) {
      if (await scheduleProspect(c, steps, cp, budget)) created++;
    }
  }
  return created;
}

/**
 * The step a due lead is on. Steps limited to other senders are skipped: the
 * lead moves to the next step that runs for its sender (saved, so the job and
 * the steps after it see the same position). Null when none is left.
 */
async function currentStep(steps: CampaignStep[], cp: CampaignProspect): Promise<{ step: CampaignStep; cp: CampaignProspect } | null> {
  const list = stepsForTrack(steps, trackOf(cp));
  const i = nextStepIndex(list, cp.current_step, cp.assigned_account_id);
  if (i === -1) return null;
  if (i !== cp.current_step) {
    await createAdminClient().from("campaign_prospects").update({ current_step: i }).eq("id", cp.id).eq("current_step", cp.current_step);
    return { step: list[i], cp: { ...cp, current_step: i } };
  }
  return { step: list[i], cp };
}

async function scheduleProspect(c: Campaign, steps: CampaignStep[], due: CampaignProspect, budget: TickBudget): Promise<boolean> {
  const admin = createAdminClient();
  const track = trackOf(due);
  const at = await currentStep(steps, due);
  if (!at) {
    await admin.from("campaign_prospects").update({ status: "completed", completed_at: new Date().toISOString(), next_action_at: null }).eq("id", due.id);
    return false;
  }
  const { step, cp } = at;
  if (step.action === "handoff") {
    await runHandoffStep(c, steps, step, cp, budget);
    return false;
  }
  if (step.action === "instantly") {
    if (budget.instantly <= 0) return false; // stays due: next tick
    budget.instantly--;
    await pushToInstantly(c, steps, step, cp);
    return false;
  }
  if (cp.connection_status === "pending" && waitsForConnection(step.action, track, triggersOf(c))) {
    await admin.from("campaign_prospects").update({ status: "waiting_connection", next_action_at: null }).eq("id", cp.id);
    return false;
  }
  if (step.action === "email" && !c.email_account_id) {
    await admin.from("campaign_prospects").update({ status: "paused", last_error: NO_EMAIL_ACCOUNT, next_action_at: null }).eq("id", cp.id);
    return false;
  }

  // Rules before RecruiterBrain: someone who left several of this sender's messages unanswered,
  // or said no to anyone, rests.
  if (CONTACT_ACTIONS.includes(step.action)) {
    const rest = await outreachRest(cp.prospect_id, new Date(), cp.assigned_account_id);
    if (rest.resting) {
      await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: rest.until, last_error: restNote(rest) }).eq("id", cp.id);
      return false;
    }
  }

  const idempotencyKey = `cp:${cp.id}:step:${step.id}`;
  const { data: existing } = await admin.from("sending_jobs").select("id, status").eq("idempotency_key", idempotencyKey).maybeSingle();

  if (existing) {
    if (existing.status === "cancelled") {
      // Revive: same job, same stored message (never regenerated).
      // It goes out from the lead's current sender (it may have been reassigned), and
      // email jobs follow the campaign's current mailbox (it may have been switched).
      const revive = { status: "scheduled", scheduled_at: new Date().toISOString(), last_error: null, completed_at: null, account_id: cp.assigned_account_id, ...(step.action === "email" ? { email_account_id: c.email_account_id } : {}) };
      await admin.from("sending_jobs").update(revive).eq("id", existing.id).eq("status", "cancelled");
      await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null }).eq("id", cp.id);
      return true;
    }
    // A job already exists (scheduled/executing/unknown/done): don't create another.
    await admin.from("campaign_prospects").update({ next_action_at: null }).eq("id", cp.id);
    return false;
  }

  const { data: prospect } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).single();
  if (!prospect) return false;
  if ((prospect as Prospect).do_not_contact) {
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: "Do not contact", next_action_at: null }).eq("id", cp.id);
    return false;
  }
  if ((prospect as Prospect).deleted_at) {
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: "Prospect deleted", next_action_at: null }).eq("id", cp.id);
    return false;
  }
  // AI-written step: the model drafts it and a person reviews it on the Drafts page.
  if (step.ai_mode && AI_ACTIONS.includes(step.action)) {
    if (budget.drafts <= 0) return false; // stays due: next tick
    budget.drafts--;
    const out = await draftForStep(c, step, cp, prospect as Prospect);
    if (out === "drafted") await notifyDraftsWaiting(c.workspace_id);
    void out;
    return false; // a job is only created when the draft is approved
  }

  const { data: customRows } = await admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", cp.prospect_id);
  const custom = Object.fromEntries((customRows ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
  // Imported without names (a list of profile URLs): the executor renders the message
  // after its own profile read, so filling the names costs no extra LinkedIn profile view.
  const renderPending = needsProfileNames(step, prospect as Prospect);
  const rendered = renderPending
    ? ({ ok: true, message: null, subject: null } as const)
    : renderStep({ step, campaign: c, campaignProspectId: cp.id, vars: prospectVariables(prospect as Prospect, custom) });

  if (!rendered.ok) {
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: rendered.error, next_action_at: null }).eq("id", cp.id);
    await recordActivity({ workspaceId: c.workspace_id, kind: "prospect_skipped", title: `Skipped a prospect in ${c.name}: ${rendered.error}`, campaignId: c.id, prospectId: cp.prospect_id });
    return false;
  }

  const { error } = await admin.from("sending_jobs").insert({
    workspace_id: c.workspace_id,
    account_id: cp.assigned_account_id,
    action: step.action,
    idempotency_key: idempotencyKey,
    campaign_id: c.id,
    campaign_prospect_id: cp.id,
    step_id: step.id,
    prospect_id: cp.prospect_id,
    target_provider_id: (prospect as Prospect).provider_id,
    ...(step.action === "email" ? { email_account_id: c.email_account_id, target_email: normalizeEmail((prospect as Prospect).email) } : {}),
    template_body: step.body,
    rendered_message: rendered.message,
    rendered_subject: rendered.subject,
    ...(renderPending ? { render_pending: true } : {}),
    scheduled_at: new Date().toISOString(),
  });
  if (error) {
    if (error.code === "23505") return false; // another worker created it first
    throw new Error(`job insert failed: ${error.message}`);
  }
  await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null }).eq("id", cp.id);
  return true;
}

/**
 * A due hand-off step. Plain: queue the lead for approval. With "AI checks
 * first" RecruiterBrain picks the play: hand off, a check-in or referral draft from
 * the same sender for review, wait, or skip (lib/campaigns/drafts). Without
 * AI on this deployment the lead is queued as if the check were off.
 */
async function runHandoffStep(c: Campaign, steps: CampaignStep[], step: CampaignStep, cp: CampaignProspect, budget: TickBudget) {
  if (step.ai_mode !== "smart" || drafterMode() === "off") {
    await queueHandoff(c, steps, step, cp);
    return;
  }
  if (budget.drafts <= 0) return; // stays due: next tick
  const { data: prospect } = await createAdminClient().from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).maybeSingle();
  if (!prospect) {
    await queueHandoff(c, steps, step, cp); // skips and moves on, as without the check
    return;
  }
  budget.drafts--;
  const out = await draftForStep(c, step, cp, prospect as Prospect);
  if (out === "drafted") await notifyDraftsWaiting(c.workspace_id);
}

/** Prospects due on a hand-off or Instantly step, whoever their sender is and whatever the hour. */
async function runDueOfflineSteps(c: Campaign, steps: CampaignStep[], now: Date, budget: TickBudget) {
  const tracks = [...new Set(steps.filter((s) => OFFLINE_ACTIONS.includes(s.action)).map((s) => trackOf(s)))];
  if (tracks.length === 0) return;
  const { data: dueRows } = await createAdminClient()
    .from("campaign_prospects")
    .select("*")
    .eq("campaign_id", c.id)
    .in("track", tracks)
    .in("status", ["pending", "in_progress"])
    .lte("next_action_at", now.toISOString())
    .order("next_action_at")
    .limit(100);
  for (const due of (dueRows ?? []) as CampaignProspect[]) {
    const at = await currentStep(steps, due);
    // No step left: the per-sender pass completes the lead in working hours.
    if (!at || !OFFLINE_ACTIONS.includes(at.step.action)) continue;
    const { step, cp } = at;
    try {
      if (step.action === "handoff") await runHandoffStep(c, steps, step, cp, budget);
      else {
        if (budget.instantly <= 0) continue; // stays due: next tick
        budget.instantly--;
        await pushToInstantly(c, steps, step, cp);
      }
    } catch (e) {
      logger.error(step.action === "handoff" ? "scheduler.handoff_failed" : "scheduler.instantly_failed", { campaign: c.id, cp: cp.id, error: (e as Error).message });
    }
  }
}

async function maybeComplete(c: Campaign) {
  const admin = createAdminClient();
  const { count: open } = await admin
    .from("campaign_prospects")
    .select("id", { count: "exact", head: true })
    .eq("campaign_id", c.id)
    .in("status", ["pending", "in_progress", "waiting_connection", "unassigned", "paused"]);
  const { count: total } = await admin.from("campaign_prospects").select("id", { count: "exact", head: true }).eq("campaign_id", c.id);
  if ((total ?? 0) > 0 && (open ?? 0) === 0) {
    // With trigger steps, late events (a reply, a late acceptance) can still restart a prospect: wait a grace period.
    if (anyBranch(triggersOf(c))) {
      const { count: recent } = await admin
        .from("campaign_prospects")
        .select("id", { count: "exact", head: true })
        .eq("campaign_id", c.id)
        .gt("completed_at", new Date(Date.now() - TRIGGER_GRACE_DAYS * 86400_000).toISOString());
      if ((recent ?? 0) > 0) return false;
    }
    await completeCampaign(c, "all prospects processed");
    return true;
  }
  return false;
}

async function completeCampaign(c: Campaign, reason: string) {
  const admin = createAdminClient();
  const { data } = await admin.from("campaigns").update({ status: "completed", completed_at: new Date().toISOString() }).eq("id", c.id).eq("status", "active").select("id");
  if (!data?.length) return;
  await admin.rpc("engine_cancel_jobs", { p_account_id: null, p_campaign_id: c.id, p_reason: "campaign_completed" });
  await notifyWorkspace(c.workspace_id, { kind: "campaign_completed", title: `Campaign “${c.name}” completed`, body: reason, link: `/campaigns/${c.id}` });
  await recordActivity({ workspaceId: c.workspace_id, kind: "campaign_completed", title: `Campaign “${c.name}” completed`, campaignId: c.id });
}
