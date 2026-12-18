import "server-only";
/**
 * Engine side of the "Add to Instantly" step (see ./step): adds a prospect who
 * reached the step to an Instantly campaign, then moves them past the step.
 * Never touches LinkedIn. Prospects without an email wait on the step until
 * one is set (resumeWaitingForEmail). Anyone who has replied to us anywhere
 * (see prior-replies.ts) is checked again right before the push and skipped.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { recordActivity } from "@/lib/audit";
import { normalizeEmail } from "@/lib/email/address";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";
import { stepsForTrack, trackOf } from "@/lib/campaigns/triggers";
import { advanceFor } from "@/lib/campaigns/step-senders";
import { findPriorReplies } from "@/lib/prospects/prior-replies";
import { instantlyCall, InstantlyError, INSTANTLY_KEY_ENV_RE } from "./client";
import { DEFAULT_INSTANTLY_KEY_ENV, instantlyLeadBody, instantlyStepConfig, pickVariant, readInstantlyLeadResponse, WAITING_FOR_EMAIL, type InstantlyPushOutcome } from "./step";

/** A failed call is retried this much later (rate limits, Instantly outages). */
export const INSTANTLY_RETRY_MINUTES = 15;
/** After this many failed attempts the enrollment is marked failed. */
export const INSTANTLY_MAX_ATTEMPTS = 8;

export type PushResult = "sent" | "waiting_email" | "skipped" | "retry" | "failed";

/** Moves the enrollment to the next step on its track, or completes it. */
async function advance(steps: CampaignStep[], cp: CampaignProspect) {
  const { index, step: next } = advanceFor(stepsForTrack(steps, trackOf(cp)), cp.current_step, cp.assigned_account_id);
  const now = new Date();
  await createAdminClient()
    .from("campaign_prospects")
    .update(
      next
        ? { current_step: index, status: "in_progress", last_error: null, next_action_at: new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() }
        : { current_step: index, status: "completed", last_error: null, completed_at: now.toISOString(), next_action_at: null },
    )
    .eq("id", cp.id);
}

async function callInstantly(keyEnv: string, body: unknown): Promise<InstantlyPushOutcome> {
  try {
    const res = await instantlyCall<{ id?: string }>(keyEnv, "POST", "/leads", body);
    return readInstantlyLeadResponse(200, res);
  } catch (e) {
    if (e instanceof InstantlyError) return readInstantlyLeadResponse(e.status, null, e.message);
    return readInstantlyLeadResponse(0, null, (e as Error).message);
  }
}

/** A prospect is due on an Instantly step. Safe to call again (one push per enrollment and step). */
export async function pushToInstantly(c: Campaign, steps: CampaignStep[], step: CampaignStep, cp: CampaignProspect): Promise<PushResult> {
  const admin = createAdminClient();
  const { data } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).maybeSingle();
  const p = data as Prospect | null;

  if (!p || p.deleted_at || p.do_not_contact || cp.replied_at) {
    // Not someone to email (or a live conversation): move on without adding them.
    await advance(steps, cp);
    return "skipped";
  }

  const email = normalizeEmail(p.email);
  if (!email) {
    await admin.from("campaign_prospects").update({ status: "paused", last_error: WAITING_FOR_EMAIL, next_action_at: null }).eq("id", cp.id);
    return "waiting_email";
  }

  // They may have answered us somewhere else since they were enrolled (another
  // campaign, another workspace such as Nirat's, or Aimfox/Instantly via Wilbur).
  // The enrollment-time check can't see that, so check again before emailing.
  let earlier: Awaited<ReturnType<typeof findPriorReplies>>;
  try {
    earlier = await findPriorReplies(admin, [{ prospectId: p.id, url: p.linkedin_url_normalized ?? p.linkedin_url, email }]);
  } catch (e) {
    const message = `Couldn't check for earlier replies: ${(e as Error).message}`.slice(0, 300);
    await admin
      .from("campaign_prospects")
      .update({ status: "in_progress", last_error: message, next_action_at: new Date(Date.now() + INSTANTLY_RETRY_MINUTES * 60_000).toISOString() })
      .eq("id", cp.id);
    logger.warn("instantly.prior_reply_check_failed", { campaign: c.id, cp: cp.id, error: message });
    return "retry";
  }
  const replied = earlier.get(p.id);
  if (replied) {
    const where = replied.where === "wilbur" ? `in Wilbur${replied.campaign ? ` (${replied.campaign})` : ""}` : "in another Recruitcha campaign";
    const reason = `Already replied to us ${where}, so not added to Instantly`;
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: reason.slice(0, 300), next_action_at: null }).eq("id", cp.id);
    await recordActivity({ workspaceId: c.workspace_id, kind: "instantly_skipped_replied", title: `Didn't add ${[p.first_name, p.last_name].filter(Boolean).join(" ") || "a prospect"} to Instantly: ${reason.toLowerCase()}`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });
    logger.info("instantly.skipped_prior_reply", { campaign: c.id, cp: cp.id, where: replied.where });
    return "skipped";
  }

  const { campaignIds, keyEnv: rawKeyEnv } = instantlyStepConfig(step);
  const keyEnv = INSTANTLY_KEY_ENV_RE.test(rawKeyEnv) ? rawKeyEnv : DEFAULT_INSTANTLY_KEY_ENV;
  const { data: prior } = await admin.from("instantly_pushes").select("id, status, attempts, instantly_campaign_id").eq("campaign_prospect_id", cp.id).eq("step_id", step.id).maybeSingle();
  if (prior?.status === "sent") {
    await advance(steps, cp);
    return "sent";
  }
  // Keep a lead on the campaign it was first given, even if the step's list changes.
  const target = prior?.instantly_campaign_id && campaignIds.includes(prior.instantly_campaign_id) ? prior.instantly_campaign_id : pickVariant(campaignIds, p.id);
  if (!target) {
    await admin.from("campaign_prospects").update({ status: "failed", last_error: "No Instantly campaign on this step", next_action_at: null }).eq("id", cp.id);
    return "failed";
  }

  const { data: customRows } = await admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", p.id);
  const custom = Object.fromEntries((customRows ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
  const outcome = await callInstantly(
    keyEnv,
    instantlyLeadBody(target, { email, first_name: p.first_name, last_name: p.last_name, company: p.company, job_title: p.job_title, linkedin_url: p.linkedin_url, custom }),
  );

  const attempts = (prior?.attempts ?? 0) + 1;
  const row = {
    workspace_id: c.workspace_id,
    campaign_id: c.id,
    campaign_prospect_id: cp.id,
    step_id: step.id,
    prospect_id: p.id,
    instantly_campaign_id: target,
    key_env: keyEnv,
    email,
    attempts,
    status: outcome.ok ? "sent" : outcome.retry && attempts < INSTANTLY_MAX_ATTEMPTS ? "pending" : "failed",
    instantly_lead_id: outcome.ok ? outcome.leadId : null,
    error: outcome.ok ? null : outcome.error,
  };
  const { error: saveErr } = await admin.from("instantly_pushes").upsert(row, { onConflict: "campaign_prospect_id,step_id" });
  if (saveErr) logger.warn("instantly.push_record_failed", { cp: cp.id, error: saveErr.message });

  if (outcome.ok) {
    await advance(steps, cp);
    await recordActivity({ workspaceId: c.workspace_id, kind: "instantly_added", title: `Added ${[p.first_name, p.last_name].filter(Boolean).join(" ") || email} to Instantly (${c.name})`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });
    logger.info("instantly.pushed", { campaign: c.id, cp: cp.id, target });
    return "sent";
  }
  if (row.status === "pending") {
    await admin
      .from("campaign_prospects")
      .update({ status: "in_progress", last_error: outcome.error, next_action_at: new Date(Date.now() + INSTANTLY_RETRY_MINUTES * 60_000).toISOString() })
      .eq("id", cp.id);
    logger.warn("instantly.push_retry", { campaign: c.id, cp: cp.id, attempts, error: outcome.error });
    return "retry";
  }
  await admin.from("campaign_prospects").update({ status: "failed", last_error: outcome.error, next_action_at: null }).eq("id", cp.id);
  logger.error("instantly.push_failed", { campaign: c.id, cp: cp.id, attempts, error: outcome.error });
  return "failed";
}

/**
 * Prospects that now have an email: enrollments parked on an Instantly step
 * for lack of one become due again. Returns how many resumed.
 */
export async function resumeWaitingForEmail(workspaceId: string, prospectIds: string[]): Promise<number> {
  if (!prospectIds.length) return 0;
  let n = 0;
  for (let i = 0; i < prospectIds.length; i += 200) {
    const { data } = await createAdminClient()
      .from("campaign_prospects")
      .update({ status: "in_progress", last_error: null, next_action_at: new Date().toISOString() })
      .eq("workspace_id", workspaceId)
      .eq("status", "paused")
      .eq("last_error", WAITING_FOR_EMAIL)
      .in("prospect_id", prospectIds.slice(i, i + 200))
      .select("id");
    n += data?.length ?? 0;
  }
  return n;
}
