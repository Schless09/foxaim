import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { NO_EMAIL_ACCOUNT } from "@/lib/engine/scheduler";

/**
 * Cancels scheduled email jobs (for a mailbox, or a campaign) and parks their
 * prospects as paused with NO_EMAIL_ACCOUNT. Choosing a mailbox for the
 * campaign later revives the SAME jobs (same stored subject and body).
 */
export async function holdEmailJobs(workspaceId: string, emailAccountId: string | null, campaignId?: string) {
  const admin = createAdminClient();
  let q = admin
    .from("sending_jobs")
    .update({ status: "cancelled", last_error: "email_account_changed", completed_at: new Date().toISOString() })
    .eq("workspace_id", workspaceId)
    .eq("action", "email")
    .eq("status", "scheduled");
  if (emailAccountId) q = q.eq("email_account_id", emailAccountId);
  if (campaignId) q = q.eq("campaign_id", campaignId);
  const { data } = await q.select("campaign_prospect_id");
  const ids = (data ?? []).map((r) => r.campaign_prospect_id as string).filter(Boolean);
  if (ids.length) {
    await admin.from("campaign_prospects").update({ status: "paused", last_error: NO_EMAIL_ACCOUNT, next_action_at: null }).in("id", ids).in("status", ["pending", "in_progress"]);
  }
  return ids.length;
}

/** Resumes prospects that were waiting for a mailbox (see holdEmailJobs / the scheduler / the executor). */
export async function resumeEmailHeldProspects(campaignId: string) {
  await createAdminClient()
    .from("campaign_prospects")
    .update({ status: "in_progress", last_error: null, next_action_at: new Date().toISOString() })
    .eq("campaign_id", campaignId)
    .eq("status", "paused")
    .eq("last_error", NO_EMAIL_ACCOUNT);
}
