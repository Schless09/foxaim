import "server-only";
/**
 * Applies campaign triggers to enrollments. Every event that can change a
 * prospect's path (acceptance, invitation timeout, reply on any channel) goes
 * through here, so the rules in lib/campaigns/triggers.ts are enforced in one
 * place. Transitions only move forward and cancel the scheduled jobs of the
 * steps they leave behind (jobs are keyed by step, so they're never revived).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { recordActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import type { Campaign, CampaignStep } from "@/lib/db/types";
import { decideAccept, decideTimeout, stepsForTrack, triggersOf, withdrawDays, type ReplyChannel, type StepTrack } from "./triggers";
import { countStepsFor, nextStepIndex } from "./step-senders";
import { branchStart, INTENT_LABEL, resolveReplyAction, snoozeUntil, type ReplyRoutes } from "./intents";
import type { ReplyClassification } from "@/lib/ai/reply-classifier";
import { supersede } from "./drafts";
import { requestInstantlyRemoval } from "@/lib/instantly/cross-stop";

type CpRow = { id: string; campaign_id: string; prospect_id: string; status: string; track: StepTrack; current_step: number; replied_at: string | null; connection_status: string; assigned_account_id: string | null; last_error: string | null };
const CP_COLS = "id, campaign_id, prospect_id, status, track, current_step, replied_at, connection_status, next_action_at, assigned_account_id, last_error";

async function loadCampaign(id: string) {
  const { data } = await createAdminClient().from("campaigns").select("*").eq("id", id).single();
  return data as Campaign | null;
}

async function trackSteps(campaignId: string, track: StepTrack) {
  const { data } = await createAdminClient().from("campaign_steps").select("*").eq("campaign_id", campaignId).eq("track", track).order("position");
  return stepsForTrack((data ?? []) as CampaignStep[], track);
}

async function cancelScheduled(cpId: string, reason: string) {
  // Drafts written for the steps being left behind no longer apply.
  await supersede({ campaignProspectId: cpId, source: "step" });
  await createAdminClient()
    .from("sending_jobs")
    .update({ status: "cancelled", last_error: reason, completed_at: new Date().toISOString() })
    .eq("campaign_prospect_id", cpId)
    .eq("status", "scheduled")
    // A queued withdrawal outlives the steps: the executor itself skips it if they accepted or replied.
    .neq("action", "withdraw_invite");
}

/** The first of a track's steps that runs for the lead's sender. */
function firstFor(steps: CampaignStep[], cp: Pick<CpRow, "assigned_account_id">) {
  const i = nextStepIndex(steps, 0, cp.assigned_account_id);
  return { index: Math.max(i, 0), step: i === -1 ? null : steps[i] };
}

/** Moves an enrollment onto a trigger's steps, starting `at` + the delay of the first step that runs for its sender. */
async function enterTrack(cp: Pick<CpRow, "id" | "assigned_account_id">, track: StepTrack, steps: CampaignStep[], at: string, extra: Record<string, unknown> = {}, startAt?: string) {
  await cancelScheduled(cp.id, `trigger_${track}`);
  const { index, step: first } = firstFor(steps, cp);
  await createAdminClient()
    .from("campaign_prospects")
    .update({
      track,
      current_step: index,
      status: "in_progress",
      track_started_at: at,
      completed_at: null,
      last_error: null,
      next_action_at: startAt ?? new Date(Date.parse(at) + (first?.delay_minutes ?? 0) * 60_000).toISOString(),
      ...extra,
    })
    .eq("id", cp.id);
}

export type ReplyOutcome = "stopped" | "branched" | "recorded" | "snoozed" | "ignored";

/**
 * A prospect replied on `channel`. With a classification, the campaign's
 * intent routes apply; without one, the channel's reply trigger does.
 */
export async function applyReply(cpId: string, channel: ReplyChannel, at: string, classification?: Pick<ReplyClassification, "intent" | "follow_up_on"> | null): Promise<ReplyOutcome> {
  const admin = createAdminClient();
  const { data } = await admin.from("campaign_prospects").select(CP_COLS).eq("id", cpId).maybeSingle();
  const cp = data as CpRow | null;
  if (!cp) return "ignored";
  const c = await loadCampaign(cp.campaign_id);
  if (!c) return "ignored";
  const t = triggersOf(c);
  const { data: stepRows } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.id).order("position");
  const allSteps = (stepRows ?? []) as CampaignStep[];
  const intent = classification?.intent ?? null;
  const action = resolveReplyAction({
    channel,
    channelRule: channel === "linkedin" ? t.on_linkedin_reply : t.on_email_reply,
    intent,
    routes: t.reply_routes as ReplyRoutes,
    track: cp.track,
    status: cp.status,
    // Only the steps that run for this lead's sender count: with none, the trigger doesn't branch.
    stepCount: (track) => countStepsFor(stepsForTrack(allSteps, track), cp.assigned_account_id),
  });
  const replied = { replied_at: cp.replied_at ?? at, replied_via: channel, ...(intent ? { reply_intent: intent } : {}) };
  // A real LinkedIn reply (not an auto-reply) takes them out of any Instantly campaign we put them in.
  if (channel === "linkedin" && intent !== "out_of_office") await requestInstantlyRemoval(c.workspace_id, cp.prospect_id, "replied_on_linkedin");

  switch (action.kind) {
    case "branch": {
      const steps = stepsForTrack(allSteps, action.track);
      await enterTrack(cp, action.track, steps, at, replied, branchStart({ at, firstDelayMinutes: firstFor(steps, cp).step?.delay_minutes ?? 0, track: action.track, followUpOn: classification?.follow_up_on }));
      await recordActivity({ workspaceId: c.workspace_id, kind: "trigger_reply", title: `Reply ${channel === "linkedin" ? "on LinkedIn" : "by email"}${intent ? ` (${INTENT_LABEL[intent]})` : ""}: follow-up steps started in ${c.name}`, campaignId: c.id, prospectId: cp.prospect_id });
      return "branched";
    }
    case "stop":
      await admin.from("campaign_prospects").update({ status: "replied", next_action_at: null, ...replied }).eq("id", cp.id);
      await cancelScheduled(cp.id, intent === "unsubscribe" ? "prospect_unsubscribed" : "prospect_replied");
      return "stopped";
    case "snooze": {
      // Auto-reply: not a human reply, so replied_at is left alone. Push pending work past their return.
      const until = snoozeUntil(at, classification?.follow_up_on);
      await admin.from("campaign_prospects").update({ next_action_at: until, reply_intent: intent }).eq("id", cp.id).not("next_action_at", "is", null);
      await admin.from("campaign_prospects").update({ reply_intent: intent }).eq("id", cp.id);
      await admin.from("sending_jobs").update({ scheduled_at: until, defer_reason: "out_of_office" }).eq("campaign_prospect_id", cp.id).eq("status", "scheduled");
      return "snoozed";
    }
    case "ignore":
      if (intent) await admin.from("campaign_prospects").update({ reply_intent: intent }).eq("id", cp.id);
      return "ignored";
    case "record":
      await admin.from("campaign_prospects").update(replied).eq("id", cp.id);
      return "recorded";
  }
}

/**
 * The invitation was accepted. Called by recordNewConnection after it marks the
 * enrollment connected. Returns true when the "accepted" steps were started.
 */
export async function applyAccept(cpId: string, at: string): Promise<"branched" | "resumed" | "none"> {
  const admin = createAdminClient();
  const { data } = await admin.from("campaign_prospects").select(CP_COLS).eq("id", cpId).maybeSingle();
  const cp = data as CpRow | null;
  if (!cp) return "none";
  const c = await loadCampaign(cp.campaign_id);
  if (!c) return "none";
  const t = triggersOf(c);
  // They're on LinkedIn now: stop any Instantly emails an "Add to Instantly" step started.
  await requestInstantlyRemoval(c.workspace_id, cp.prospect_id, "accepted_on_linkedin");
  const accepted = t.on_accept === "branch" ? await trackSteps(c.id, "accepted") : [];
  const decision = decideAccept({ rule: t.on_accept, track: cp.track, status: cp.status, acceptedSteps: countStepsFor(accepted, cp.assigned_account_id), replied: Boolean(cp.replied_at), lastError: cp.last_error });

  if (decision === "branch") {
    await enterTrack(cp, "accepted", accepted, at);
    return "branched";
  }
  if (decision === "resume") {
    const steps = await trackSteps(c.id, cp.track);
    const i = nextStepIndex(steps, cp.current_step, cp.assigned_account_id);
    const delay = (i === -1 ? null : steps[i])?.delay_minutes ?? 0;
    await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: new Date(Date.parse(at) + delay * 60_000).toISOString() }).eq("id", cp.id).eq("status", "waiting_connection");
    return "resumed";
  }
  return "none";
}

/**
 * Invitations pending longer than the campaign's timeout: end the sequence or
 * start the "not accepted" steps. With "not accepted" steps, enrollments whose
 * main sequence already completed (it ended with the invitation) qualify too.
 */
export async function applyInviteTimeouts(c: Campaign, now: Date) {
  const admin = createAdminClient();
  const t = triggersOf(c);
  const cutoff = new Date(now.getTime() - t.invite_timeout_days * 86400_000).toISOString();
  const statuses = ["pending", "in_progress", "waiting_connection", ...(t.on_not_accepted === "branch" ? ["completed"] : [])];
  const { data } = await admin
    .from("campaign_prospects")
    .select(CP_COLS)
    .eq("campaign_id", c.id)
    .eq("track", "main")
    .eq("connection_status", "pending")
    .in("status", statuses)
    .lt("invited_at", cutoff)
    .limit(500);
  if (!data?.length) return 0;
  const steps = t.on_not_accepted === "branch" ? await trackSteps(c.id, "not_accepted") : [];
  const at = now.toISOString();
  let n = 0;
  for (const cp of data as CpRow[]) {
    const d = decideTimeout({ rule: t.on_not_accepted, track: cp.track, status: cp.status, notAcceptedSteps: countStepsFor(steps, cp.assigned_account_id) });
    if (d === "branch") await enterTrack(cp, "not_accepted", steps, at);
    else if (d === "stop") {
      await cancelScheduled(cp.id, "invitation_not_accepted");
      await admin.from("campaign_prospects").update({ status: "completed", completed_at: at, next_action_at: null, last_error: "Invitation not accepted" }).eq("id", cp.id);
    }
    if (d !== "none") n++;
  }
  logger.info("triggers.invite_timeouts", { campaign: c.id, count: n, branch: t.on_not_accepted === "branch" });
  return n;
}

/** Reasons a withdrawal job was cancelled for good (anything else, e.g. a pause, is retried). */
const WITHDRAW_FINAL = ["account_removed", "tenant_mismatch"];

/**
 * Invitations still pending after the campaign's timeout are withdrawn from
 * LinkedIn (when the campaign says so). This only queues a 'withdraw_invite'
 * job for the sender who invited them; the executor claims it through the
 * safety gate (working hours, pacing, daily action ceiling) like any action.
 * Independent of the timeout's stop/branch outcome, and queued once per
 * enrollment (invite_withdrawn_at).
 */
export async function queueInviteWithdrawals(c: Campaign, now: Date) {
  const t = triggersOf(c);
  if (!t.withdraw_on_timeout) return 0;
  const admin = createAdminClient();
  const at = now.toISOString();

  // Withdrawals cancelled by a pause or an account outage go back in the queue.
  await admin
    .from("sending_jobs")
    .update({ status: "scheduled", scheduled_at: at, last_error: null, completed_at: null })
    .eq("campaign_id", c.id)
    .eq("action", "withdraw_invite")
    .eq("status", "cancelled")
    .not("last_error", "in", `(${WITHDRAW_FINAL.join(",")})`);

  const cutoff = new Date(now.getTime() - withdrawDays(t) * 86400_000).toISOString();
  const { data } = await admin
    .from("campaign_prospects")
    .select("id, workspace_id, prospect_id, assigned_account_id, replied_at, status")
    .eq("campaign_id", c.id)
    .eq("connection_status", "pending")
    .is("invite_withdrawn_at", null)
    .is("replied_at", null)
    .not("assigned_account_id", "is", null)
    .lt("invited_at", cutoff)
    .limit(200);
  if (!data?.length) return 0;

  let n = 0;
  for (const cp of data) {
    if (cp.status === "replied") continue;
    // The invitation's id comes from the job that sent it.
    const { data: inviteJob } = await admin
      .from("sending_jobs")
      .select("target_provider_id")
      .eq("campaign_prospect_id", cp.id)
      .eq("action", "connection_request")
      .eq("status", "succeeded")
      .order("completed_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const { error } = await admin.from("sending_jobs").insert({
      workspace_id: cp.workspace_id,
      account_id: cp.assigned_account_id,
      action: "withdraw_invite",
      idempotency_key: `cp:${cp.id}:withdraw_invite`,
      campaign_id: c.id,
      campaign_prospect_id: cp.id,
      prospect_id: cp.prospect_id,
      target_provider_id: inviteJob?.target_provider_id ?? null,
      scheduled_at: at,
    });
    if (error && error.code !== "23505") {
      logger.warn("triggers.withdraw_queue_failed", { cp: cp.id, error: error.message });
      continue;
    }
    await admin.from("campaign_prospects").update({ invite_withdrawn_at: at }).eq("id", cp.id);
    n++;
  }
  logger.info("triggers.withdrawals_queued", { campaign: c.id, count: n });
  return n;
}
