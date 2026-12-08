import "server-only";
/**
 * The Slack message for a conversation: posted when a new reply arrives (in the
 * workspace's channel, Settings), then updated in place when it's drafted,
 * sent or acknowledged, from Slack or from the app.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { appUrl } from "@/lib/env";
import { logger } from "@/lib/logger";
import { postToChannelDetailed, slackConfigured, slackInteractive, updateSlackMessage } from "@/lib/slack";
import { INTENT_LABEL, type ReplyIntent } from "@/lib/campaigns/intents";
import { alertBlocks, type AlertView } from "./slack-blocks";
import { conversationContext, quickReplies } from "./templates";
import { aiBlockedReason } from "./ai-draft";

/** Replies that don't need a person: no Slack alert. */
export const QUIET_INTENTS: ReplyIntent[] = ["unsubscribe", "out_of_office"];

async function view(conversationId: string, state: AlertView["state"], doneBy?: string | null): Promise<{ view: AlertView; workspaceId: string; slack: { channel: string | null; ts: string | null } } | null> {
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, attendee_profile_url, attendee_headline, mailbox, account_id, last_reply_intent, draft_body, draft_subject, draft_source, draft_template_id, draft_updated_at, slack_channel, slack_ts")
    .eq("id", conversationId)
    .maybeSingle();
  if (!c) return null;
  const ctx = await conversationContext(conversationId);
  if (!ctx) return null;
  const [{ data: latest }, { data: rc }, { data: tpl }, { data: ws }, replies, aiBlocked] = await Promise.all([
    admin.from("messages").select("body").eq("conversation_id", c.id).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1).maybeSingle(),
    admin.from("reply_classifications").select("summary").eq("conversation_id", c.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    c.draft_template_id ? admin.from("templates").select("name").eq("id", c.draft_template_id).maybeSingle() : Promise.resolve({ data: null }),
    admin.from("workspace_settings").select("test_mode").eq("workspace_id", c.workspace_id).maybeSingle(),
    quickReplies(ctx),
    aiBlockedReason(ctx),
  ]);
  const intent = c.last_reply_intent as ReplyIntent | null;
  const label = c.draft_source === "ai" ? "AI draft" : c.draft_source === "soft_reject" ? "Soft reject" : c.draft_source === "template" ? ((tpl?.name as string) ?? "Template") : "Edited";
  return {
    workspaceId: c.workspace_id as string,
    slack: { channel: c.slack_channel as string | null, ts: c.slack_ts as string | null },
    view: {
      conversationId: c.id as string,
      channel: c.channel as "linkedin" | "instantly",
      leadName: (c.attendee_name as string | null) ?? "Someone",
      profileUrl: (c.attendee_profile_url as string | null) ?? null,
      leadDetail: c.attendee_headline as string | null,
      sender: ctx.senderName ?? (c.mailbox as string | null),
      campaignName: ctx.campaign?.name || null,
      intentLabel: intent && intent !== "other" ? INTENT_LABEL[intent] : null,
      summary: (rc?.summary as string | null) ?? null,
      latestReply: (latest?.body as string | null) ?? "",
      draft: c.draft_body ? { body: c.draft_body as string, subject: c.draft_subject as string | null, label, stamp: c.draft_updated_at as string | null } : null,
      quickReplies: replies,
      aiAvailable: !aiBlocked,
      state,
      doneBy,
      url: appUrl(`/unibox?c=${c.id}`),
      testMode: Boolean(ws?.test_mode),
    },
  };
}

/** Posts a new Slack message for a new reply (and remembers it on the conversation). */
export async function postReplyAlert(conversationId: string): Promise<void> {
  if (!slackConfigured()) return;
  const v = await view(conversationId, "open");
  if (!v) return;
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspace_settings").select("slack_channel").eq("workspace_id", v.workspaceId).maybeSingle();
  const msg = alertBlocks(slackInteractive() ? v.view : { ...v.view, quickReplies: [], aiAvailable: false, draft: null });
  const r = await postToChannelDetailed((ws?.slack_channel as string | null) ?? null, msg);
  if (!r.ok) {
    logger.warn("inbox.slack_post_failed", { conversationId, error: r.error });
    return;
  }
  if (r.channel && r.ts) await admin.from("conversations").update({ slack_channel: r.channel, slack_ts: r.ts }).eq("id", conversationId);
}

/** Re-renders the conversation's Slack message (after a draft, send or acknowledge). */
export async function refreshReplyAlert(conversationId: string, state: AlertView["state"] = "open", doneBy?: string | null): Promise<void> {
  const v = await view(conversationId, state, doneBy);
  if (!v?.slack.channel || !v.slack.ts) return;
  const r = await updateSlackMessage(v.slack.channel, v.slack.ts, alertBlocks(v.view));
  if (!r.ok) logger.warn("inbox.slack_update_failed", { conversationId, error: r.error });
}
