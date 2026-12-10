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
import { alertBlocks, alertRetryDelayMinutes, type AlertView } from "./slack-blocks";
import { conversationContext, quickReplies } from "./templates";
import { aiBlockedReason } from "./ai-draft";
import { enrollmentFor, suggestedRoute } from "@/lib/handoffs/route";

/** The suggested hand-off route for the conversation's lead, by name, while they haven't been handed off yet. */
async function routeFor(c: { workspace_id: string; prospect_id: string | null; account_id: string | null }): Promise<string | null> {
  if (!c.prospect_id) return null;
  const e = await enrollmentFor(c.workspace_id, c.prospect_id, c.account_id);
  if (!e || e.status === "handed_off") return null;
  const route = await suggestedRoute(e.campaignId);
  return route.length ? route.map((r) => r.name).join(" + ") : null;
}

/** Replies that don't need a person: no Slack alert. */
export const QUIET_INTENTS: ReplyIntent[] = ["unsubscribe", "out_of_office"];

async function view(conversationId: string, state: AlertView["state"], doneBy?: string | null): Promise<{ view: AlertView; workspaceId: string; slack: { channel: string | null; ts: string | null } } | null> {
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, attendee_profile_url, attendee_headline, mailbox, account_id, prospect_id, last_reply_intent, draft_body, draft_subject, draft_source, draft_template_id, draft_updated_at, slack_channel, slack_ts")
    .eq("id", conversationId)
    .maybeSingle();
  if (!c) return null;
  const ctx = await conversationContext(conversationId);
  if (!ctx) return null;
  const [{ data: latest }, { data: rc }, { data: tpl }, { data: ws }, replies, aiBlocked, route] = await Promise.all([
    admin.from("messages").select("body").eq("conversation_id", c.id).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1).maybeSingle(),
    admin.from("reply_classifications").select("summary").eq("conversation_id", c.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    c.draft_template_id ? admin.from("templates").select("name").eq("id", c.draft_template_id).maybeSingle() : Promise.resolve({ data: null }),
    admin.from("workspace_settings").select("test_mode").eq("workspace_id", c.workspace_id).maybeSingle(),
    quickReplies(ctx),
    aiBlockedReason(ctx),
    state === "open" ? routeFor({ workspace_id: c.workspace_id as string, prospect_id: c.prospect_id as string | null, account_id: c.account_id as string | null }).catch(() => null) : Promise.resolve(null),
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
      route,
    },
  };
}

/**
 * Posts a new Slack message for a new reply (and remembers it on the conversation).
 * If Slack refuses it, the error is kept and the engine retries it with backoff
 * (see retryReplyAlerts) while the reply still needs an answer.
 */
export async function postReplyAlert(conversationId: string): Promise<void> {
  if (!slackConfigured()) return;
  const v = await view(conversationId, "open");
  if (!v) return;
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspace_settings").select("slack_channel").eq("workspace_id", v.workspaceId).maybeSingle();
  const msg = alertBlocks(slackInteractive() ? v.view : { ...v.view, quickReplies: [], aiAvailable: false, draft: null, route: null });
  const r = await postToChannelDetailed((ws?.slack_channel as string | null) ?? null, msg);
  if (!r.ok) {
    logger.warn("inbox.slack_post_failed", { conversationId, error: r.error });
    const { data: c } = await admin.from("conversations").select("slack_alert_attempts").eq("id", conversationId).maybeSingle();
    const attempts = ((c?.slack_alert_attempts as number | null) ?? 0) + 1;
    const wait = alertRetryDelayMinutes(attempts);
    await admin
      .from("conversations")
      .update({ slack_alert_error: (r.error ?? "unknown").slice(0, 300), slack_alert_attempts: attempts, slack_alert_next_at: wait === null ? null : new Date(Date.now() + wait * 60_000).toISOString() })
      .eq("id", conversationId);
    return;
  }
  await admin
    .from("conversations")
    .update({ ...(r.channel && r.ts ? { slack_channel: r.channel, slack_ts: r.ts } : {}), slack_alert_error: null, slack_alert_attempts: 0, slack_alert_next_at: null })
    .eq("id", conversationId);
}

/**
 * Engine step: posts again the reply alerts Slack refused, once each is due.
 * Gives up on one that no longer needs an answer: already posted, answered
 * (our message is the latest) or acknowledged (archived).
 */
export async function retryReplyAlerts({ limit = 10, timeLeft = () => Infinity }: { limit?: number; timeLeft?: () => number } = {}) {
  const out = { posted: 0, failed: 0, dropped: 0 };
  if (!slackConfigured()) return out;
  const admin = createAdminClient();
  const { data: due } = await admin
    .from("conversations")
    .select("id, slack_ts, status, last_message_direction, last_reply_intent")
    .lte("slack_alert_next_at", new Date().toISOString())
    .order("slack_alert_next_at")
    .limit(limit);
  for (const c of due ?? []) {
    if (timeLeft() < 5_000) break;
    // Claim it for a few minutes so an overlapping tick doesn't post it twice.
    const { data: claimed } = await admin
      .from("conversations")
      .update({ slack_alert_next_at: new Date(Date.now() + 5 * 60_000).toISOString() })
      .eq("id", c.id)
      .lte("slack_alert_next_at", new Date().toISOString())
      .select("id")
      .maybeSingle();
    if (!claimed) continue;
    const stillNeeded = !c.slack_ts && c.status !== "archived" && c.last_message_direction === "inbound" && !QUIET_INTENTS.includes(c.last_reply_intent as ReplyIntent);
    if (!stillNeeded) {
      await admin.from("conversations").update({ slack_alert_next_at: null }).eq("id", c.id);
      out.dropped++;
      continue;
    }
    await postReplyAlert(c.id as string);
    const { data: after } = await admin.from("conversations").select("slack_ts").eq("id", c.id).maybeSingle();
    if (after?.slack_ts) out.posted++;
    else out.failed++;
  }
  return out;
}

/** Re-renders the conversation's Slack message (after a draft, send or acknowledge). */
export async function refreshReplyAlert(conversationId: string, state: AlertView["state"] = "open", doneBy?: string | null): Promise<void> {
  const v = await view(conversationId, state, doneBy);
  if (!v?.slack.channel || !v.slack.ts) return;
  const r = await updateSlackMessage(v.slack.channel, v.slack.ts, alertBlocks(v.view));
  if (!r.ok) logger.warn("inbox.slack_update_failed", { conversationId, error: r.error });
}
