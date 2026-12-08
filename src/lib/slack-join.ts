import "server-only";
/**
 * "Someone joined" alerts: posted to the workspace's own Slack channel
 * (workspace_settings.slack_channel, set in Settings) when a person connects
 * their LinkedIn through a share link or accepts a team invitation. Workspaces
 * without a channel get nothing. Never throws.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { appUrl } from "@/lib/env";
import { logger } from "@/lib/logger";
import { postToChannelDetailed, slackConfigured } from "@/lib/slack";

export async function postWorkspaceJoinAlert(workspaceId: string, text: string, path = "/accounts"): Promise<void> {
  try {
    if (!slackConfigured()) return;
    const admin = createAdminClient();
    const [{ data: settings }, { data: ws }] = await Promise.all([
      admin.from("workspace_settings").select("slack_channel").eq("workspace_id", workspaceId).maybeSingle(),
      admin.from("workspaces").select("name").eq("id", workspaceId).maybeSingle(),
    ]);
    const channel = (settings?.slack_channel as string | null)?.trim();
    if (!channel) return;
    const line = `:wave: ${text}${ws?.name ? ` (${ws.name})` : ""}`;
    const r = await postToChannelDetailed(channel, { text: `${line} ${appUrl(path)}`, blocks: [{ type: "section", text: { type: "mrkdwn", text: `${line}\n<${appUrl(path)}|Open in Recruitcha GTM>` } }] });
    if (!r.ok) logger.warn("slack.join_alert_failed", { workspaceId, error: r.error });
  } catch (err) {
    logger.warn("slack.join_alert_error", { workspaceId, error: (err as Error).message });
  }
}
