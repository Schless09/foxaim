import "server-only";
/**
 * Works through atlas_sync_items: finds or creates each person in Atlas
 * (candidates for recruiting, contacts for business development), adds a note
 * with the LinkedIn conversation, and adds them to the configured list.
 * Later messages are noted one by one (see ./reply-log.ts).
 * Runs from the engine tick; failures retry with backoff.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { appUrl } from "@/lib/env";
import { decryptSecret } from "@/lib/secrets";
import { AUDIENCE_LABEL, type CampaignAudience } from "@/lib/campaigns/audience";
import { AtlasClient, AtlasError } from "./client";
import { atlasNote, backoffMinutes, MAX_ATTEMPTS, splitName, type NoteMessage } from "./format";

export const ATLAS_KEY_PURPOSE = "atlas.api_key";

type Item = {
  id: string;
  workspace_id: string;
  prospect_id: string;
  conversation_id: string | null;
  campaign_id: string | null;
  audience: CampaignAudience | null;
  attempts: number;
  atlas_person_id: string | null;
};

type Connection = { client: AtlasClient; candidateListId: string | null; contactListId: string | null };

export async function atlasClientFor(workspaceId: string): Promise<Connection | null> {
  const { data } = await createAdminClient()
    .from("atlas_connections")
    .select("api_key_encrypted, atlas_user_email, enabled, candidate_list_id, contact_list_id")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (!data?.enabled) return null;
  return {
    client: new AtlasClient(decryptSecret(data.api_key_encrypted as string, ATLAS_KEY_PURPOSE), data.atlas_user_email as string),
    candidateListId: (data.candidate_list_id as string | null) || null,
    contactListId: (data.contact_list_id as string | null) || null,
  };
}

/** Claims due items one at a time with a lease, so overlapping ticks never double-send. */
export async function processAtlasQueue({ limit = 20, timeLeft = () => Infinity }: { limit?: number; timeLeft?: () => number } = {}) {
  const admin = createAdminClient();
  const now = new Date();
  const { data: due } = await admin
    .from("atlas_sync_items")
    .select("id")
    .eq("status", "pending")
    .lte("next_attempt_at", now.toISOString())
    .order("next_attempt_at")
    .limit(limit);
  const out = { synced: 0, retrying: 0, failed: 0, skipped: 0 };
  const connections = new Map<string, Connection | null>();
  for (const { id } of due ?? []) {
    if (timeLeft() < 5_000) break;
    const lease = new Date(Date.now() + 10 * 60_000).toISOString();
    const { data: claimed } = await admin
      .from("atlas_sync_items")
      .update({ next_attempt_at: lease, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "pending")
      .lte("next_attempt_at", new Date().toISOString())
      .select("id, workspace_id, prospect_id, conversation_id, campaign_id, audience, attempts, atlas_person_id")
      .maybeSingle();
    if (!claimed) continue;
    const item = claimed as Item;
    if (!connections.has(item.workspace_id)) {
      try {
        connections.set(item.workspace_id, await atlasClientFor(item.workspace_id));
      } catch (e) {
        connections.set(item.workspace_id, null);
        logger.error("atlas.connection_unreadable", { workspace: item.workspace_id, error: (e as Error).message });
      }
    }
    const r = await syncItem(item, connections.get(item.workspace_id) ?? null);
    out[r]++;
  }
  return out;
}

async function finish(item: Item, patch: Record<string, unknown>) {
  await createAdminClient().from("atlas_sync_items").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", item.id);
}

async function syncItem(item: Item, conn: Connection | null): Promise<"synced" | "retrying" | "failed" | "skipped"> {
  const admin = createAdminClient();
  if (!conn) {
    await finish(item, { status: "skipped", last_error: "Atlas isn't connected for this workspace" });
    return "skipped";
  }
  if (!item.audience) {
    await finish(item, { status: "skipped", last_error: "The campaign has no audience. Choose candidate or contact in the Unibox." });
    return "skipped";
  }
  try {
    const { data: p } = await admin
      .from("prospects")
      .select("first_name, last_name, linkedin_url, linkedin_url_normalized, company, job_title, email, headline")
      .eq("workspace_id", item.workspace_id)
      .eq("id", item.prospect_id)
      .maybeSingle();
    if (!p) {
      await finish(item, { status: "skipped", last_error: "Prospect was deleted" });
      return "skipped";
    }
    const context = await noteContext(item);
    const fallbackName = context.attendeeName ? splitName(context.attendeeName) : { first: null, last: null };
    const linkedinUrl = (p.linkedin_url_normalized as string) || (p.linkedin_url as string);
    const person = {
      firstName: (p.first_name as string | null) ?? fallbackName.first,
      lastName: (p.last_name as string | null) ?? fallbackName.last,
      linkedinUrl,
      email: (p.email as string | null) ?? null,
      title: (p.job_title as string | null) ?? null,
      company: (p.company as string | null) ?? null,
      headline: (p.headline as string | null) ?? null,
    };

    const { personId, created } = await conn.client.findOrCreatePerson(person, item.audience);
    await conn.client.addNote(personId, atlasNote({ ...context, audienceLabel: AUDIENCE_LABEL[item.audience], link: item.conversation_id ? appUrl(`/unibox?c=${item.conversation_id}`) : null }));
    const listId = item.audience === "recruiting" ? conn.candidateListId : conn.contactListId;
    if (listId) await conn.client.addToList(listId, personId);

    await finish(item, { status: "synced", atlas_person_id: personId, atlas_created: created, synced_at: new Date().toISOString(), last_error: null, attempts: item.attempts + 1 });
    await admin.from("atlas_connections").update({ last_success_at: new Date().toISOString() }).eq("workspace_id", item.workspace_id);
    return "synced";
  } catch (e) {
    const err = e as Error;
    const attempts = item.attempts + 1;
    const auth = err instanceof AtlasError && (err.status === 401 || err.status === 403);
    const retryable = !(err instanceof AtlasError) || err.retryable;
    logger.warn("atlas.sync_failed", { item: item.id, attempts, error: err.message });
    if (auth) {
      await admin.from("atlas_connections").update({ last_error: "Atlas rejected the API key. Reconnect Atlas in Settings.", last_error_at: new Date().toISOString() }).eq("workspace_id", item.workspace_id);
    }
    if (retryable && !auth && attempts < MAX_ATTEMPTS) {
      await finish(item, { attempts, last_error: err.message.slice(0, 500), next_attempt_at: new Date(Date.now() + backoffMinutes(attempts) * 60_000).toISOString() });
      return "retrying";
    }
    await finish(item, { status: "failed", attempts, last_error: err.message.slice(0, 500) });
    return "failed";
  }
}

/** Who reached them, from which campaign, and the conversation so far. */
async function noteContext(item: Item) {
  const admin = createAdminClient();
  let senderName: string | null = null;
  let attendeeName: string | null = null;
  let messages: NoteMessage[] = [];
  if (item.conversation_id) {
    const { data: conv } = await admin
      .from("conversations")
      .select("attendee_name, linkedin_accounts(display_name)")
      .eq("workspace_id", item.workspace_id)
      .eq("id", item.conversation_id)
      .maybeSingle();
    attendeeName = (conv?.attendee_name as string | null) ?? null;
    senderName = (conv?.linkedin_accounts as unknown as { display_name: string | null } | null)?.display_name ?? null;
    const { data: msgs } = await admin
      .from("messages")
      .select("direction, body, sent_at")
      .eq("workspace_id", item.workspace_id)
      .eq("conversation_id", item.conversation_id)
      .order("sent_at", { ascending: false })
      .limit(12);
    messages = ((msgs ?? []) as NoteMessage[]).reverse();
  }
  let campaignName: string | null = null;
  if (item.campaign_id) {
    const { data: c } = await admin.from("campaigns").select("name").eq("workspace_id", item.workspace_id).eq("id", item.campaign_id).maybeSingle();
    campaignName = (c?.name as string | null) ?? null;
  }
  return { senderName, attendeeName, campaignName, messages };
}
