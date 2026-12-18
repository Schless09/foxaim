import "server-only";
/**
 * Event-driven waits: brings someone RecruiterBrain is waiting on back early.
 *
 * - A waiting campaign decision: the step is due again, so the scheduler
 *   re-reads their context and RecruiterBrain picks a play again.
 * - A planned reply follow-up: brought forward to now, so the next follow-up
 *   run has RecruiterBrain look at the conversation again.
 *
 * Events reach the person in every workspace of the company (lib/people). A
 * wake only makes RecruiterBrain decide again: drafts still wait for a person,
 * and the rules (do-not-contact, outreach rest) still apply. See notes/recruiter-brain.md.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { prospectsOfSamePerson } from "@/lib/people";

export type WakeReason = "revisit" | "job_change" | "work_anniversary" | "company_news" | "they_wrote" | "matching_role" | "layoff";

export const WAKE_LABEL: Record<WakeReason, string> = {
  revisit: "the revisit date came",
  job_change: "they changed jobs",
  work_anniversary: "a work anniversary is coming up",
  company_news: "there's news at their company",
  they_wrote: "they wrote to the team",
  matching_role: "a new role may fit them",
  layoff: "their company announced layoffs",
};

/** Wakes every waiting decision of this prospect (one workspace). Returns how many enrollments were woken. */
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

/**
 * Wakes the person behind this prospect everywhere: waiting campaign decisions
 * and planned reply follow-ups, in every workspace. `skipConversationId` leaves
 * one conversation alone (the one they just wrote in: RecruiterBrain already
 * decides on that reply). `workspaceId` limits it to one workspace (an event
 * only that workspace may know about).
 */
export async function wakePerson(prospectId: string, reason: WakeReason, opts: { now?: Date; skipConversationId?: string | null; workspaceId?: string } = {}): Promise<{ decisions: number; followUps: number }> {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const all = (await prospectsOfSamePerson(prospectId)).filter((p) => !opts.workspaceId || p.workspace_id === opts.workspaceId);
  let decisions = 0;
  for (const p of all) decisions += await wakeWaiting(p.workspace_id, p.id, reason, now);

  let followUps = 0;
  const ids = all.map((p) => p.id);
  if (ids.length) {
    const { data: convs } = await admin.from("conversations").select("id").in("prospect_id", ids);
    const convIds = (convs ?? []).map((c) => c.id as string).filter((id) => id !== opts.skipConversationId);
    if (convIds.length) {
      const { data } = await admin
        .from("reply_plans")
        .update({ next_at: now.toISOString(), woken_by: reason, woken_at: now.toISOString() })
        .in("conversation_id", convIds)
        .eq("status", "scheduled")
        .gt("next_at", now.toISOString())
        .select("id");
      followUps = data?.length ?? 0;
    }
  }
  if (followUps) logger.info("intel.follow_ups_woken", { prospect: prospectId, reason, followUps });
  return { decisions, followUps };
}
