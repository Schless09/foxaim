import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { refreshReplyAlert } from "./slack-alert";
import { clearDraft } from "./templates";

/**
 * A reply draft approved on the Drafts page was just sent by the executor. Close the
 * conversation's loop the way a Unibox send does: clear its draft, mark it replied and
 * redraw its Slack alert as sent, so the Slack card stops offering Send.
 */
export async function closeConversationAfterDraftSent(a: { conversationId: string; decidedBy: string | null; simulated: boolean }): Promise<void> {
  const admin = createAdminClient();
  await clearDraft(a.conversationId);
  await admin.from("conversations").update({ status: "open", unread_count: 0, replied_at: new Date().toISOString() }).eq("id", a.conversationId);
  let who: string | null = null;
  if (a.decidedBy) {
    const { data } = await admin.from("profiles").select("full_name, email").eq("id", a.decidedBy).maybeSingle();
    who = ((data?.full_name as string | null) || (data?.email as string | null)) ?? null;
  }
  await refreshReplyAlert(a.conversationId, "sent", `${who ?? "someone"}${a.simulated ? " (test mode, not sent)" : ""}`);
}
