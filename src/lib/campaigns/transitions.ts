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
import { decideAccept, decideTimeout, stepsForTrack, triggersOf, type ReplyChannel, type StepTrack } from "./triggers";
import { branchStart, INTENT_LABEL, resolveReplyAction, snoozeUntil, type ReplyRoutes } from "./intents";
import type { ReplyClassification } from "@/lib/ai/reply-classifier";
import { supersede } from "./drafts";

type CpRow = { id: string; campaign_id: string; prospect_id: string; status: string; track: StepTrack; current_step: number; replied_at: string | null; connection_status: string };
const CP_COLS = "id, campaign_id, prospect_id, status, track, current_step, replied_at, connection_status, next_action_at";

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
    .eq("status", "scheduled");
}

/** Moves an enrollment onto a trigger's steps, starting `at` + the first step's delay. */
async function enterTrack(cp: Pick<CpRow, "id">, track: StepTrack, steps: CampaignStep[], at: string, extra: Record<string, unknown> = {}, startAt?: string) {
  await cancelScheduled(cp.id, `trigger_${track}`);
  const first = steps[0];
  await createAdminClient()
    .from("campaign_prospects")
    .update({
      track,
      current_step: 0,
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
    stepCount: (track) => stepsForTrack(allSteps, track).length,
  });
  const replied = { replied_at: cp.replied_at ?? at, replied_via: channel, ...(intent ? { reply_intent: intent } : {}) };

  switch (action.kind) {
    case "branch": {
      const steps = stepsForTrack(allSteps, action.track);
      await enterTrack(cp, action.track, steps, at, replied, branchStart({ at, firstDelayMinutes: steps[0]?.delay_minutes ?? 0, track: action.track, followUpOn: classification?.follow_up_on }));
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
  const accepted = t.on_accept === "branch" ? await trackSteps(c.id, "accepted") : [];
  const decision = decideAccept({ rule: t.on_accept, track: cp.track, status: cp.status, acceptedSteps: accepted.length });

  if (decision === "branch") {
    await enterTrack(cp, "accepted", accepted, at);
    return "branched";
  }
  if (decision === "resume") {
    const steps = await trackSteps(c.id, cp.track);
    const delay = steps[cp.current_step]?.delay_minutes ?? 0;
    await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: new Date(Date.parse(at) + delay * 60_000).toISOString() }).eq("id", cp.id).eq("status", "waiting_connection");
    return "resumed";
  }
  return "none";
}

/** Invitations pending longer than the campaign's timeout: end the sequence or start the "not accepted" steps. */
export async function applyInviteTimeouts(c: Campaign, now: Date) {
  const admin = createAdminClient();
  const t = triggersOf(c);
  const cutoff = new Date(now.getTime() - t.invite_timeout_days * 86400_000).toISOString();
  const { data } = await admin
    .from("campaign_prospects")
    .select(CP_COLS)
    .eq("campaign_id", c.id)
    .eq("track", "main")
    .eq("connection_status", "pending")
    .in("status", ["pending", "in_progress", "waiting_connection"])
    .lt("invited_at", cutoff)
    .limit(500);
  if (!data?.length) return 0;
  const steps = t.on_not_accepted === "branch" ? await trackSteps(c.id, "not_accepted") : [];
  const at = now.toISOString();
  let n = 0;
  for (const cp of data as CpRow[]) {
    const d = decideTimeout({ rule: t.on_not_accepted, track: cp.track, status: cp.status, notAcceptedSteps: steps.length });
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
