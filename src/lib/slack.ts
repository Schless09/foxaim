import "server-only";
/**
 * Posting to Slack. Prefers a bot token (SLACK_BOT_TOKEN, chat.postMessage to
 * SLACK_UNIBOX_CHANNEL); falls back to an incoming webhook (SLACK_UNIBOX_WEBHOOK_URL).
 * Never throws: Slack being down must not stop the engine.
 */
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

export type SlackMessage = { text: string; blocks?: unknown[]; thread_ts?: string; reply_broadcast?: boolean };
/** `uncertain`: no clear answer came back, so the message may or may not be in Slack. */
export type SlackPostResult = { ok: boolean; error?: string; channel?: string; ts?: string; uncertain?: boolean };

export function slackConfigured(): boolean {
  const e = env();
  return Boolean(e.SLACK_BOT_TOKEN || e.SLACK_UNIBOX_WEBHOOK_URL);
}

/** Posts to the Unibox channel. `error` is Slack's reason when it refused (e.g. not_in_channel). */
export async function postToUniboxChannelDetailed(msg: SlackMessage): Promise<{ ok: boolean; error?: string; channel?: string; ts?: string }> {
  return postToChannelDetailed(null, msg);
}

/**
 * Posts to a channel (name or ID), or to SLACK_UNIBOX_CHANNEL when `channel` is
 * null. A named channel needs the bot token; the webhook fallback only reaches
 * its own channel. `token` posts with another token, e.g. a person's own.
 */
export async function postToChannelDetailed(channel: string | null, msg: SlackMessage, token?: string): Promise<SlackPostResult> {
  const e = env();
  const target = channel?.trim() || e.SLACK_UNIBOX_CHANNEL;
  try {
    const bearer = token || e.SLACK_BOT_TOKEN;
    if (bearer) {
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: target, unfurl_links: false, unfurl_media: false, ...msg }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; channel?: string; ts?: string } | null;
      if (!json?.ok) {
        // not_in_channel: invite the bot to the channel (/invite @bot). channel_not_found: use the channel ID.
        logger.warn("slack.post_failed", { status: res.status, error: json?.error ?? "unknown", channel: target });
        return { ok: false, error: json?.error ?? `HTTP ${res.status}`, uncertain: !json?.error };
      }
      return { ok: true, channel: json.channel, ts: json.ts };
    }
    if (e.SLACK_UNIBOX_WEBHOOK_URL && !channel?.trim()) {
      const res = await fetch(e.SLACK_UNIBOX_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) logger.warn("slack.webhook_failed", { status: res.status });
      return res.ok ? { ok: true } : { ok: false, error: `Webhook HTTP ${res.status}` };
    }
  } catch (err) {
    logger.warn("slack.post_error", { error: (err as Error).message });
    return { ok: false, error: (err as Error).message, uncertain: true };
  }
  return { ok: false, error: "Slack is not set up (SLACK_BOT_TOKEN or SLACK_UNIBOX_WEBHOOK_URL)" };
}

export async function postToUniboxChannel(msg: SlackMessage): Promise<boolean> {
  return (await postToUniboxChannelDetailed(msg)).ok;
}

/** Edits a message the bot posted (chat.update). Needs the bot token; never throws. */
export async function updateSlackMessage(channel: string, ts: string, msg: SlackMessage): Promise<{ ok: boolean; error?: string }> {
  const e = env();
  if (!e.SLACK_BOT_TOKEN) return { ok: false, error: "no_token" };
  try {
    const res = await fetch("https://slack.com/api/chat.update", {
      method: "POST",
      headers: { Authorization: `Bearer ${e.SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel, ts, ...msg }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!json?.ok) {
      logger.warn("slack.update_failed", { status: res.status, error: json?.error ?? "unknown" });
      return { ok: false, error: json?.error ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    logger.warn("slack.update_error", { error: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

/** Approve / Dismiss buttons in Slack need the bot token (to look up who clicked) and the signing secret. */
export function slackInteractive(): boolean {
  const e = env();
  return Boolean(e.SLACK_BOT_TOKEN && e.SLACK_SIGNING_SECRET);
}

/** The email of a Slack user (needs the users:read.email scope), to match them to an app user. */
export async function slackUserEmail(userId: string): Promise<{ email: string | null; error?: string }> {
  const e = env();
  if (!e.SLACK_BOT_TOKEN) return { email: null, error: "no_token" };
  try {
    const res = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${e.SLACK_BOT_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; user?: { profile?: { email?: string } } } | null;
    if (!json?.ok) return { email: null, error: json?.error ?? `HTTP ${res.status}` };
    return { email: json.user?.profile?.email?.toLowerCase() ?? null, error: json.user?.profile?.email ? undefined : "no_email (add the users:read.email scope)" };
  } catch (err) {
    return { email: null, error: (err as Error).message };
  }
}

/** Replaces or answers a message through an interaction's response_url (only Slack's own hooks). */
export async function respondToSlack(responseUrl: string, body: Record<string, unknown>): Promise<void> {
  if (!/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return;
  try {
    await fetch(responseUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    logger.warn("slack.respond_failed", { error: (err as Error).message });
  }
}

/** Opens a modal (views.open) from a button click's trigger_id. Needs the bot token; never throws. */
export async function openSlackModal(triggerId: string, view: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  const e = env();
  if (!e.SLACK_BOT_TOKEN) return { ok: false, error: "no_token" };
  try {
    const res = await fetch("https://slack.com/api/views.open", {
      method: "POST",
      headers: { Authorization: `Bearer ${e.SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ trigger_id: triggerId, view }),
      signal: AbortSignal.timeout(2_500),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    return json?.ok ? { ok: true } : { ok: false, error: json?.error ?? `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
