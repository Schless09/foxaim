import "server-only";
/**
 * Sending a reply in a conversation, from the Unibox or Slack.
 *
 * LinkedIn: a manual_message job through the executor and its safety gate
 * (account health, emergency stop, message ceiling, test mode, audit).
 * Email (Instantly): Instantly sends it from the thread's mailbox, with the
 * workspace's CC list; test mode simulates it and the emergency stop blocks it.
 *
 * Either way the working draft and any AI suggestion are cleared, the Slack
 * message shows it was answered, and Ashby gets the outbound note.
 */
import { after } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { audit } from "@/lib/audit";
import { executeJob } from "@/lib/engine/executor";
import { DEFER_REASON_LABELS } from "@/lib/engine/safety";
import { supersede } from "@/lib/campaigns/drafts";
import { resolveConversationPerson } from "@/lib/sync/inbox";
import { mailboxSignature, postReply } from "@/lib/instantly/client";
import { ccList, replyHtml, replyText } from "@/lib/instantly/format";
import { replySubject } from "@/lib/instantly/payload";
import { refreshConversation } from "@/lib/instantly/inbox";
import { clearDraft } from "./templates";
import { refreshReplyAlert } from "./slack-alert";
import { logReplyToAshby } from "./ashby-log";

export type SendOutcome = { outcome: "succeeded" | "simulated" | "duplicate" } | { outcome: "unknown"; message: string };

export class SendError extends Error {}

export async function sendConversationReply(a: { conversationId: string; userId: string; userName?: string | null; text: string; subject?: string | null; nonce: string; via: "app" | "slack" }): Promise<SendOutcome> {
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("*").eq("id", a.conversationId).maybeSingle();
  if (!conv) throw new SendError("Conversation not found");
  const text = a.text.trim();
  if (!text) throw new SendError("Message is empty");
  const r = conv.channel === "instantly" ? await sendInstantly(conv, a, text) : await sendLinkedIn(conv, a, text);
  if (r.outcome === "duplicate") return r;

  const now = new Date().toISOString();
  await supersede({ conversationId: conv.id as string, source: "reply" });
  await clearDraft(conv.id as string);
  await admin.from("conversations").update({ status: "open", unread_count: 0, replied_at: now }).eq("id", conv.id);
  await audit({ workspaceId: conv.workspace_id as string, actorId: a.userId, action: "conversation.replied", entityType: "conversation", entityId: conv.id as string, metadata: { channel: conv.channel, via: a.via, outcome: r.outcome } });
  // LinkedIn: the message comes back through the webhook, which logs it (once, by its LinkedIn id).
  if (r.outcome !== "simulated" && conv.channel === "instantly") {
    await logReplyToAshby({ conversationId: conv.id as string, direction: "outbound", messageKey: `sent:${a.nonce}`, text, at: now }).catch((e) => logger.warn("inbox.ashby_outbound_failed", { error: (e as Error).message }));
  }
  await refreshReplyAlert(conv.id as string, "sent", `${a.userName ?? "someone"}${a.via === "slack" ? " in Slack" : ""}${r.outcome === "simulated" ? " (test mode, not sent)" : ""}`).catch(() => undefined);
  return r;
}

type Conv = Record<string, unknown> & { id: string; workspace_id: string };

async function sendLinkedIn(conv: Conv, a: { userId: string; nonce: string }, text: string): Promise<SendOutcome> {
  const admin = createAdminClient();
  // Someone from the network list may still carry a placeholder id: get their real LinkedIn id first.
  if (String(conv.attendee_provider_id).startsWith("pub:")) {
    const { data: acc } = await admin.from("linkedin_accounts").select("id, unipile_account_id").eq("id", conv.account_id).single();
    if (!acc) throw new SendError("This conversation's LinkedIn account is gone");
    try {
      conv.attendee_provider_id = await resolveConversationPerson(conv as unknown as { id: string; workspace_id: string; attendee_provider_id: string }, acc as { id: string; unipile_account_id: string });
    } catch (e) {
      throw new SendError((e as Error).message);
    }
  }
  const { data: job, error } = await admin
    .from("sending_jobs")
    .insert({
      workspace_id: conv.workspace_id, account_id: conv.account_id, action: "manual_message", idempotency_key: `manual:${a.nonce}`,
      conversation_id: conv.id, prospect_id: conv.prospect_id ?? null, target_provider_id: conv.attendee_provider_id, rendered_message: text, template_body: text, max_attempts: 1, created_by: a.userId,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return { outcome: "duplicate" };
    throw new SendError("Could not queue the message");
  }
  const r = await executeJob(job.id as string);
  if (r.outcome === "succeeded" || r.outcome === "simulated") return { outcome: r.outcome };
  if (r.outcome === "unknown") return { outcome: "unknown", message: "Delivery couldn't be confirmed. We'll verify with LinkedIn before any retry." };
  throw new SendError(DEFER_REASON_LABELS[r.detail ?? ""] ?? r.detail ?? "Message not sent");
}

async function sendInstantly(conv: Conv, a: { nonce: string; subject?: string | null }, text: string): Promise<SendOutcome> {
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspace_settings").select("test_mode, emergency_stop, reply_cc").eq("workspace_id", conv.workspace_id).maybeSingle();
  if (ws?.emergency_stop) throw new SendError("The emergency stop is on for this workspace");
  // One send per compose: a double click or a Slack retry is a no-op.
  const { data: claim } = await admin
    .from("instantly_events")
    .upsert({ org_id: conv.instantly_org_id, event_type: "outbound_reply", idempotency_key: `send:${a.nonce}`, payload: { conversation_id: conv.id }, status: "processed", processed_at: new Date().toISOString(), workspace_id: conv.workspace_id }, { onConflict: "idempotency_key", ignoreDuplicates: true })
    .select("id");
  if (!claim?.length) return { outcome: "duplicate" };

  const subject = (a.subject?.trim() || replySubject(conv.subject as string | null)).slice(0, 200);
  const now = new Date().toISOString();
  if (ws?.test_mode !== false) {
    await admin.from("messages").insert({ workspace_id: conv.workspace_id, conversation_id: conv.id, account_id: null, external_id: `test:${a.nonce}`, direction: "outbound", body: text, subject, sender_label: `${conv.mailbox} (test mode)`, sent_at: now, status: "sent" });
    await admin.from("conversations").update({ last_message_at: now, last_message_preview: text.slice(0, 280), last_message_direction: "outbound", last_activity_at: now }).eq("id", conv.id);
    return { outcome: "simulated" };
  }
  if (!conv.reply_to_email_id) throw new SendError("There's no email from them to reply to yet");
  const keyEnv = conv.instantly_key_env as string;
  const mailbox = conv.mailbox as string;
  const signature = await mailboxSignature(keyEnv, mailbox);
  try {
    await postReply(keyEnv, { mailbox, replyToEmailId: conv.reply_to_email_id as string, subject, text: replyText(text, signature), html: replyHtml(text, signature), cc: ccList(ws?.reply_cc as string | null, [mailbox, conv.lead_email as string]) });
  } catch (e) {
    await admin.from("instantly_events").delete().eq("idempotency_key", `send:${a.nonce}`); // allow a retry
    throw new SendError(`Instantly didn't send it: ${(e as Error).message.slice(0, 200)}`);
  }
  // Show it right away; the thread refresh replaces it with Instantly's copy.
  await admin.from("messages").insert({ workspace_id: conv.workspace_id, conversation_id: conv.id, account_id: null, external_id: `sent:${a.nonce}`, direction: "outbound", body: text, subject, sender_label: mailbox, sent_at: now, status: "sent" });
  await admin.from("conversations").update({ last_message_at: now, last_message_preview: text.slice(0, 280), last_message_direction: "outbound", last_activity_at: now }).eq("id", conv.id);
  // Pull Instantly's copy after the response (it replaces the placeholder above).
  try {
    after(() => new Promise((r) => setTimeout(r, 5_000)).then(() => refreshConversation(conv.id as string)).catch((e) => logger.warn("inbox.refresh_after_send_failed", { error: (e as Error).message })));
  } catch {
    // Outside a request (scripts): the next sync picks it up.
  }
  return { outcome: "succeeded" };
}
