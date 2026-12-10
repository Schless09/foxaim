import "server-only";
/**
 * Global sending protection. Every outbound action — LinkedIn campaign steps,
 * manual inbox replies AND campaign emails — must be claimed here first. The decision itself is
 * made inside Postgres (engine_claim_job) within one transaction that locks the
 * job and the LinkedIn account row, so concurrent workers and campaigns sharing
 * an account can never exceed its configured ceilings.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";

export type ClaimResult =
  | { ok: true; job_id: string; usage_date: string }
  | { ok: false; reason: string; final?: boolean; retry_at?: string };

/**
 * Email jobs are claimed by engine_claim_email_job (locks the mailbox, enforces
 * its own ceiling and pacing). Everything else goes through the LinkedIn gate.
 */
export async function claimJob(jobId: string, action?: string): Promise<ClaimResult> {
  const fn = action === "email" ? "engine_claim_email_job" : "engine_claim_job";
  const { data, error } = await createAdminClient().rpc(fn, { p_job_id: jobId });
  if (error) {
    logger.error("safety.claim_failed", { job: jobId, error: error.message });
    return { ok: false, reason: "claim_error" };
  }
  const r = data as ClaimResult;
  if (!r.ok) logger.debug("safety.deferred", { job: jobId, reason: r.reason });
  return r;
}

export const DEFER_REASON_LABELS: Record<string, string> = {
  emergency_stop: "Emergency stop is active",
  account_unavailable: "Account paused or not connected",
  account_removed: "Account removed",
  outside_working_hours: "Outside working hours",
  pacing: "Waiting for pacing interval",
  no_working_days: "No working days configured",
  daily_action_limit: "Daily action limit reached",
  daily_invite_limit: "Daily invitation limit reached",
  pending_invite_limit: "Too many pending invitations on this account",
  daily_message_limit: "Daily message limit reached",
  daily_inmail_limit: "Daily InMail limit reached",
  daily_profile_visit_limit: "Daily profile visit limit reached",
  error_backoff: "Retrying after an error",
  recently_contacted: "Another account contacted this person recently",
  outreach_rest: "Resting: several messages in a row went unanswered",
  awaiting_connection: "Waiting for LinkedIn to show the new connection",
  email_account_unavailable: "Email account paused or not connected",
  email_account_removed: "Email account removed",
  daily_email_limit: "Daily email limit reached",
  no_email_account: "No email account selected",
};
