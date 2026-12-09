import "server-only";
/**
 * Atlas reply log: once someone is in Atlas (their sync item is synced), every
 * later message in their conversations, theirs or ours, is added to them as a
 * note, the way Dover logs replies. People not yet in Atlas get nothing here:
 * their first sync writes the whole conversation (see ./sync.ts).
 *
 * Each message is noted once (atlas_reply_logs claims it first). Never throws
 * from the reply path.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { appUrl } from "@/lib/env";
import { AtlasError } from "./client";
import { atlasReplyNote } from "./format";
import { atlasClientFor } from "./sync";

type Conv = {
  id: string;
  workspace_id: string;
  channel: "linkedin" | "instantly";
  prospect_id: string | null;
  attendee_name: string | null;
  mailbox: string | null;
  linkedin_accounts: { display_name: string | null } | null;
};

export async function logReplyToAtlas(a: { conversationId: string; direction: "inbound" | "outbound"; messageKey: string; text: string; at: string }): Promise<void> {
  const text = a.text.trim();
  if (!text) return;
  const admin = createAdminClient();
  const { data } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, prospect_id, attendee_name, mailbox, linkedin_accounts(display_name)")
    .eq("id", a.conversationId)
    .maybeSingle();
  const c = data as unknown as Conv | null;
  if (!c?.prospect_id) return;

  const { data: item } = await admin
    .from("atlas_sync_items")
    .select("status, atlas_person_id, synced_at, campaign_id")
    .eq("workspace_id", c.workspace_id)
    .eq("prospect_id", c.prospect_id)
    .maybeSingle();
  // Not in Atlas yet (or a sync is queued): that sync's note carries the whole conversation.
  if (item?.status !== "synced" || !item.atlas_person_id) return;
  // Sent before the last sync: already in that sync's note.
  if (item.synced_at && Date.parse(a.at) < Date.parse(item.synced_at as string)) return;

  const conn = await atlasClientFor(c.workspace_id).catch(() => null);
  if (!conn) return;

  const { data: claim } = await admin
    .from("atlas_reply_logs")
    .upsert({ workspace_id: c.workspace_id, conversation_id: c.id, event_key: `${a.direction}:${a.messageKey}` }, { onConflict: "conversation_id,event_key", ignoreDuplicates: true })
    .select("id");
  const claimId = claim?.[0]?.id as string | undefined;
  if (!claimId) return;

  const personId = item.atlas_person_id as string;
  try {
    let campaignName: string | null = null;
    if (item.campaign_id) {
      const { data: camp } = await admin.from("campaigns").select("name").eq("id", item.campaign_id).maybeSingle();
      campaignName = (camp?.name as string | null) ?? null;
    }
    await conn.client.addNote(
      personId,
      atlasReplyNote({
        direction: a.direction,
        channel: c.channel,
        senderName: c.linkedin_accounts?.display_name ?? c.mailbox,
        attendeeName: c.attendee_name,
        campaignName,
        at: a.at,
        text,
        link: appUrl(`/unibox?c=${c.id}`),
      }),
    );
    await admin.from("atlas_reply_logs").update({ status: "logged", atlas_person_id: personId }).eq("id", claimId);
  } catch (e) {
    const err = e as Error;
    logger.warn("atlas.reply_log_failed", { conversation: c.id, error: err.message });
    if (err instanceof AtlasError && (err.status === 401 || err.status === 403)) {
      await admin.from("atlas_connections").update({ last_error: "Atlas rejected the API key. Reconnect Atlas in Settings.", last_error_at: new Date().toISOString() }).eq("workspace_id", c.workspace_id);
    }
    await admin.from("atlas_reply_logs").update({ status: "failed", atlas_person_id: personId, error: err.message.slice(0, 500) }).eq("id", claimId);
  }
}
