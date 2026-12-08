import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { refreshReplyAlert } from "./slack-alert";
import { clearDraft } from "./templates";

/**
 * Someone answered the conversation outside the Unibox send button: close its loop
 * the way a Unibox send does. Clear its draft, mark it replied and redraw its Slack
 * alert as replied, so the Slack card stops offering Send.
 */
export async function closeConversationAsReplied(a: { conversationId: string; doneBy: string; at?: string }): Promise<void> {
  const admin = createAdminClient();
  await clearDraft(a.conversationId);
  await admin.from("conversations").update({ status: "open", unread_count: 0, replied_at: a.at ?? new Date().toISOString() }).eq("id", a.conversationId);
  await refreshReplyAlert(a.conversationId, "sent", a.doneBy);
}

/** A reply draft approved on the Drafts page was just sent by the executor. */
export async function closeConversationAfterDraftSent(a: { conversationId: string; decidedBy: string | null; simulated: boolean }): Promise<void> {
  let who: string | null = null;
  if (a.decidedBy) {
    const { data } = await createAdminClient().from("profiles").select("full_name, email").eq("id", a.decidedBy).maybeSingle();
    who = ((data?.full_name as string | null) || (data?.email as string | null)) ?? null;
  }
  await closeConversationAsReplied({ conversationId: a.conversationId, doneBy: `${who ?? "someone"}${a.simulated ? " (test mode, not sent)" : ""}` });
}

/**
 * An outbound LinkedIn message the app didn't send (typed in LinkedIn itself) answers
 * the prospect's latest message: mark the Slack alert replied, if one is still open.
 */
export async function closeIfRepliedOutside(a: { conversationId: string; senderName: string | null; at: string }): Promise<void> {
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("slack_ts, replied_at").eq("id", a.conversationId).maybeSingle();
  if (!conv?.slack_ts) return;
  const { data: lastIn } = await admin.from("messages").select("sent_at").eq("conversation_id", a.conversationId).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1);
  const inboundAt = lastIn?.[0]?.sent_at as string | undefined;
  if (!inboundAt || Date.parse(a.at) < Date.parse(inboundAt)) return; // not an answer to their message
  if (conv.replied_at && Date.parse(conv.replied_at as string) >= Date.parse(inboundAt)) return; // already marked replied
  await closeConversationAsReplied({ conversationId: a.conversationId, doneBy: `${a.senderName ?? "the sender"} on LinkedIn`, at: a.at });
}
