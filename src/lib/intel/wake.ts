import "server-only";
/**
 * Brings a lead RecruiterBrain decided to wait on back now: the campaign step is due
 * again, so the scheduler re-reads their context and picks a play again (a
 * job change or a work anniversary is in that context).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";

export type WakeReason = "revisit" | "job_change" | "work_anniversary" | "company_news";

/** Wakes every waiting decision of this prospect. Returns how many enrollments were woken. */
export async function wakeWaiting(workspaceId: string, prospectId: string, reason: WakeReason, now = new Date()): Promise<number> {
  const admin = createAdminClient();
  const { data: waiting } = await admin
    .from("outreach_decisions")
    .select("id, campaign_prospect_id")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .eq("status", "waiting");
  let woken = 0;
  for (const d of (waiting ?? []) as { id: string; campaign_prospect_id: string }[]) {
    const { data: claimed } = await admin
      .from("outreach_decisions")
      .update({ status: "woken", woken_at: now.toISOString(), woken_by: reason })
      .eq("id", d.id)
      .eq("status", "waiting")
      .select("id");
    if (!claimed?.length) continue;
    // Only an enrollment still parked on RecruiterBrain step comes back.
    const { data: cp } = await admin
      .from("campaign_prospects")
      .update({ next_action_at: now.toISOString(), last_error: null })
      .eq("id", d.campaign_prospect_id)
      .in("status", ["pending", "in_progress"])
      .select("id");
    if (cp?.length) woken++;
  }
  if (woken) logger.info("intel.woken", { prospect: prospectId, reason, woken });
  return woken;
}
