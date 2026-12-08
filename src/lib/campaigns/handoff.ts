import "server-only";
/**
 * Hand-off: a person on the team wrote to a prospect themselves, so campaign
 * automation for that prospect stops in every campaign of the workspace.
 *
 * Two ways in:
 *  - a manual reply from the Unibox (executor, `manual_message` job)
 *  - an outbound message that arrives by webhook but wasn't sent by the engine,
 *    i.e. someone replied straight from LinkedIn
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { Conversation, LinkedInAccount } from "@/lib/db/types";
import { isEngineMessage } from "./handoff-match";
import { requestInstantlyRemoval } from "@/lib/instantly/cross-stop";

/** Ends the prospect's active enrollments and cancels their scheduled jobs. Returns how many enrollments ended. */
export async function handOffProspect(workspaceId: string, prospectId: string, sentAt: string = new Date().toISOString()): Promise<number> {
  // The conversation is on LinkedIn now: no Instantly emails alongside it.
  await requestInstantlyRemoval(workspaceId, prospectId, "messaged_on_linkedin");
  const { data, error } = await createAdminClient().rpc("engine_hand_off", { p_workspace_id: workspaceId, p_prospect_id: prospectId, p_sent_at: sentAt });
  if (error) {
    logger.error("handoff.failed", { prospect: prospectId, error: error.message });
    return 0;
  }
  return (data as number) ?? 0;
}

/**
 * Called for an outbound message seen by webhook or sync. Campaign messages and
 * connection notes the engine sent also come back this way (an accepted invite
 * with a note opens a chat that contains the note), so only messages that don't
 * match anything the engine sent to this person count as a hand-off.
 */
export async function handOffIfSentByPerson(
  account: Pick<LinkedInAccount, "id" | "workspace_id">,
  conversation: Pick<Conversation, "prospect_id" | "attendee_provider_id">,
  body: string,
  sentAt: string,
): Promise<number> {
  if (!conversation.prospect_id) return 0;
  const { data: sent } = await createAdminClient()
    .from("sending_jobs")
    .select("rendered_message, rendered_subject")
    .eq("account_id", account.id)
    .eq("target_provider_id", conversation.attendee_provider_id)
    .in("action", ["connection_request", "message", "inmail"])
    .in("status", ["executing", "succeeded", "unknown"])
    .not("rendered_message", "is", null)
    .order("created_at", { ascending: false })
    .limit(50);
  if (isEngineMessage(body, (sent ?? []) as { rendered_message: string | null; rendered_subject: string | null }[])) return 0;
  return handOffProspect(account.workspace_id, conversation.prospect_id, sentAt);
}
