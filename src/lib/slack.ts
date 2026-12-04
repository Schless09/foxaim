import "server-only";
/**
 * Posting to Slack. Prefers a bot token (SLACK_BOT_TOKEN, chat.postMessage to
 * SLACK_UNIBOX_CHANNEL); falls back to an incoming webhook (SLACK_UNIBOX_WEBHOOK_URL).
 * Never throws: Slack being down must not stop the engine.
 */
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

export type SlackMessage = { text: string; blocks?: unknown[] };

export function slackConfigured(): boolean {
  const e = env();
  return Boolean(e.SLACK_BOT_TOKEN || e.SLACK_UNIBOX_WEBHOOK_URL);
}

/** Posts to the Unibox channel. `error` is Slack's reason when it refused (e.g. not_in_channel). */
export async function postToUniboxChannelDetailed(msg: SlackMessage): Promise<{ ok: boolean; error?: string }> {
  const e = env();
  try {
    if (e.SLACK_BOT_TOKEN) {
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { Authorization: `Bearer ${e.SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: e.SLACK_UNIBOX_CHANNEL, unfurl_links: false, unfurl_media: false, ...msg }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!json?.ok) {
        // not_in_channel: invite the bot to the channel (/invite @bot). channel_not_found: use the channel ID.
        logger.warn("slack.post_failed", { status: res.status, error: json?.error ?? "unknown", channel: e.SLACK_UNIBOX_CHANNEL });
        return { ok: false, error: json?.error ?? `HTTP ${res.status}` };
      }
      return { ok: true };
    }
    if (e.SLACK_UNIBOX_WEBHOOK_URL) {
      const res = await fetch(e.SLACK_UNIBOX_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) logger.warn("slack.webhook_failed", { status: res.status });
      return res.ok ? { ok: true } : { ok: false, error: `Webhook HTTP ${res.status}` };
    }
  } catch (err) {
    logger.warn("slack.post_error", { error: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
  return { ok: false, error: "Slack is not set up (SLACK_BOT_TOKEN or SLACK_UNIBOX_WEBHOOK_URL)" };
}

export async function postToUniboxChannel(msg: SlackMessage): Promise<boolean> {
  return (await postToUniboxChannelDetailed(msg)).ok;
}
