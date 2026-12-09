import "server-only";
import { queueAtlasOnReply } from "@/lib/atlas/queue";
import { isRestricted, isTrackedContact } from "./contact-scope";
import { processProspectReply } from "@/lib/campaigns/reply-intake";
import { createAdminClient } from "@/lib/supabase/admin";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import type { Conversation, LinkedInAccount } from "@/lib/db/types";
import type { UnipileMessage, UnipileUser } from "@/lib/unipile/types";
import { getUnipile } from "@/lib/unipile";
import { handOffIfSentByPerson } from "@/lib/campaigns/handoff";
import { afterInboundReply } from "@/lib/inbox/after-reply";
import { logReplyToAts } from "@/lib/inbox/ats-log";
import { queueHandoffOnBookingLink } from "@/lib/handoffs";

type Attendee = {
  providerId: string;
  name?: string | null;
  avatarUrl?: string | null;
  profileUrl?: string | null;
  headline?: string | null;
  publicIdentifier?: string | null;
};

export function attendeeFromUser(u: UnipileUser | null | undefined): Attendee | null {
  if (!u?.id) return null;
  const name = u.display_name || [u.first_name, u.last_name].filter(Boolean).join(" ") || null;
  return {
    providerId: u.id,
    name,
    avatarUrl: u.public_picture_url ?? null,
    profileUrl: u.profile_url ?? (u.public_identifier ? `https://www.linkedin.com/in/${u.public_identifier}` : null),
    // v2 sends the LinkedIn headline as `description`.
    headline: u.headline ?? u.description ?? null,
    publicIdentifier: u.public_identifier ?? null,
  };
}

/** Links a conversation to a known prospect (and its campaign) when possible. */
async function matchProspect(account: Pick<LinkedInAccount, "id" | "workspace_id">, a: Attendee) {
  const admin = createAdminClient();
  // Separate parameterized queries (no filter-string interpolation of external values).
  const base = () => admin.from("prospects").select("id, provider_id").eq("workspace_id", account.workspace_id).is("deleted_at", null);
  let prospect = (await base().eq("provider_id", a.providerId).limit(1)).data?.[0];
  if (!prospect && a.publicIdentifier) {
    prospect = (await base().eq("public_identifier", a.publicIdentifier.toLowerCase()).limit(1)).data?.[0];
  }
  if (!prospect) return { prospectId: null, campaignId: null, campaignProspectId: null };
  if (!prospect.provider_id) await admin.from("prospects").update({ provider_id: a.providerId }).eq("id", prospect.id);
  const { data: cps } = await admin
    .from("campaign_prospects")
    .select("id, campaign_id, status")
    .eq("prospect_id", prospect.id)
    .eq("assigned_account_id", account.id)
    .order("created_at", { ascending: false })
    .limit(1);
  return { prospectId: prospect.id as string, campaignId: (cps?.[0]?.campaign_id as string) ?? null, campaignProspectId: (cps?.[0]?.id as string) ?? null };
}

/** Find-or-create the conversation for (account, attendee). Never duplicates. */
export async function upsertConversation(
  account: Pick<LinkedInAccount, "id" | "workspace_id">,
  attendee: Attendee,
  chatId?: string | null,
): Promise<Conversation> {
  const admin = createAdminClient();
  let existing = (await admin.from("conversations").select("*").eq("account_id", account.id).eq("attendee_provider_id", attendee.providerId).limit(1)).data;
  if (!existing?.[0] && chatId) {
    existing = (await admin.from("conversations").select("*").eq("account_id", account.id).eq("unipile_chat_id", chatId).limit(1)).data;
  }
  if (existing?.[0]) {
    const c = existing[0] as Conversation;
    const patch: Record<string, unknown> = {};
    if (chatId && !c.unipile_chat_id) patch.unipile_chat_id = chatId;
    if (attendee.name && !c.attendee_name) patch.attendee_name = attendee.name;
    if (attendee.avatarUrl && attendee.avatarUrl !== c.attendee_avatar_url) patch.attendee_avatar_url = attendee.avatarUrl;
    if (attendee.profileUrl && !c.attendee_profile_url) patch.attendee_profile_url = attendee.profileUrl;
    if (attendee.headline && !c.attendee_headline) patch.attendee_headline = attendee.headline;
    if (!c.prospect_id) {
      const m = await matchProspect(account, attendee);
      if (m.prospectId) Object.assign(patch, { prospect_id: m.prospectId, campaign_id: m.campaignId });
    }
    if (Object.keys(patch).length) {
      const { data } = await admin.from("conversations").update(patch).eq("id", c.id).select("*").single();
      return (data as Conversation) ?? c;
    }
    return c;
  }

  const m = await matchProspect(account, attendee);
  const { data, error } = await admin
    .from("conversations")
    .upsert(
      {
        workspace_id: account.workspace_id,
        account_id: account.id,
        unipile_chat_id: chatId ?? null,
        attendee_provider_id: attendee.providerId,
        attendee_name: attendee.name ?? null,
        attendee_avatar_url: attendee.avatarUrl ?? null,
        attendee_profile_url: attendee.profileUrl ?? null,
        attendee_headline: attendee.headline ?? null,
        prospect_id: m.prospectId,
        campaign_id: m.campaignId,
      },
      { onConflict: "account_id,attendee_provider_id" },
    )
    .select("*")
    .single();
  if (error) throw new Error(`conversation upsert failed: ${error.message}`);
  return data as Conversation;
}

/**
 * Stores a message once (dedupe on account + Unipile message id). If the engine
 * already stored the outbound message without an id, the webhook copy is merged
 * into it instead of creating a duplicate.
 */
export async function storeMessage(args: {
  account: Pick<LinkedInAccount, "id" | "workspace_id">;
  conversation: Conversation;
  unipileMessageId: string | null;
  direction: "inbound" | "outbound";
  body: string;
  sentAt: string;
  senderProviderId?: string | null;
  jobId?: string | null;
  status?: "sent" | "delivered" | "seen";
}): Promise<{ inserted: boolean }> {
  const admin = createAdminClient();
  if (args.unipileMessageId) {
    const { data: dup } = await admin
      .from("messages")
      .select("id")
      .eq("account_id", args.account.id)
      .eq("unipile_message_id", args.unipileMessageId)
      .maybeSingle();
    if (dup) return { inserted: false };
    if (args.direction === "outbound") {
      const since = new Date(Date.parse(args.sentAt) - 15 * 60_000).toISOString();
      const { data: pending } = await admin
        .from("messages")
        .select("id")
        .eq("conversation_id", args.conversation.id)
        .eq("direction", "outbound")
        .is("unipile_message_id", null)
        .eq("body", args.body)
        .gte("sent_at", since)
        .limit(1);
      if (pending?.[0]) {
        await admin.from("messages").update({ unipile_message_id: args.unipileMessageId }).eq("id", pending[0].id);
        return { inserted: false };
      }
    }
  }
  const { error } = await admin.from("messages").insert({
    workspace_id: args.account.workspace_id,
    conversation_id: args.conversation.id,
    account_id: args.account.id,
    unipile_message_id: args.unipileMessageId,
    direction: args.direction,
    body: args.body,
    sent_at: args.sentAt,
    sender_provider_id: args.senderProviderId ?? null,
    job_id: args.jobId ?? null,
    status: args.status ?? "sent",
  });
  if (error) {
    if (error.code === "23505") return { inserted: false };
    throw new Error(`message insert failed: ${error.message}`);
  }

  const c = args.conversation;
  const isNewer = !c.last_message_at || Date.parse(args.sentAt) >= Date.parse(c.last_message_at);
  const patch: Record<string, unknown> = {};
  if (isNewer) {
    Object.assign(patch, {
      last_message_at: args.sentAt,
      last_message_preview: args.body.slice(0, 160),
      last_message_direction: args.direction,
      last_activity_at: args.sentAt,
    });
  }
  if (args.direction === "inbound") {
    patch.unread_count = (c.unread_count ?? 0) + 1;
    if (c.status !== "archived") patch.status = "needs_reply";
  } else if (isNewer && c.status === "needs_reply") {
    patch.status = "open";
  }
  if (Object.keys(patch).length) await admin.from("conversations").update(patch).eq("id", c.id);
  return { inserted: true };
}

/** Prospect replied on LinkedIn: classify it and let the campaign's routes decide (stop, keep going, follow-ups...). */
async function handleReply(account: Pick<LinkedInAccount, "id" | "workspace_id">, conversation: Conversation, msg: Pick<UnipileMessage, "id" | "text" | "timestamp">) {
  if (!conversation.prospect_id) return;
  const { data: cps } = await createAdminClient()
    .from("campaign_prospects")
    .select("id")
    .eq("prospect_id", conversation.prospect_id)
    .eq("assigned_account_id", account.id)
    .in("status", ["pending", "in_progress", "waiting_connection", "completed"]);
  await processProspectReply({
    workspaceId: account.workspace_id,
    prospectId: conversation.prospect_id,
    channel: "linkedin",
    text: msg.text ?? "",
    at: new Date().toISOString(),
    sourceRef: msg.id,
    conversationId: conversation.id,
    campaignProspectIds: (cps ?? []).map((c) => c.id as string),
  });
}

/** Entry point for message.new webhooks and reconciliation. */
export async function ingestUnipileMessage(account: LinkedInAccount, msg: UnipileMessage): Promise<{ stored: boolean; conversation?: Conversation }> {
  if (msg.is_event || msg.is_deleted) return { stored: false };
  const admin = createAdminClient();
  const outbound = Boolean(msg.is_sender) || (account.provider_id != null && msg.sender_id === account.provider_id);

  let attendee: Attendee | null = null;
  if (!outbound) {
    attendee = attendeeFromUser(msg.sender ?? (msg.sender_id ? { id: msg.sender_id } : null));
  } else {
    const { data: conv } = await admin
      .from("conversations")
      .select("attendee_provider_id")
      .eq("account_id", account.id)
      .eq("unipile_chat_id", msg.chat_id)
      .maybeSingle();
    if (conv) attendee = { providerId: conv.attendee_provider_id as string };
    else {
      try {
        const chat = await getUnipile().getChat(account.unipile_account_id, msg.chat_id);
        if (chat.user_id && chat.is_1to1 !== false) attendee = { providerId: chat.user_id, name: chat.name, avatarUrl: chat.public_picture_url };
      } catch (e) {
        logger.warn("inbox.chat_lookup_failed", { account: account.id, error: (e as Error).message });
      }
    }
  }
  if (!attendee) {
    logger.warn("inbox.unknown_attendee", { account: account.id, chat: msg.chat_id });
    return { stored: false };
  }

  // An account limited to campaign and list contacts never stores a chat with
  // anyone else (a conversation already in the system keeps syncing).
  if (isRestricted(account)) {
    const { data: known } = await admin.from("conversations").select("id").eq("account_id", account.id).eq("attendee_provider_id", attendee.providerId).limit(1);
    if (!known?.length && !(await isTrackedContact(account, { provider_id: attendee.providerId, public_identifier: attendee.publicIdentifier }))) {
      logger.info("inbox.untracked", { account: account.id });
      return { stored: false };
    }
  }

  const conversation = await upsertConversation(account, attendee, msg.chat_id);
  const { inserted } = await storeMessage({
    account,
    conversation,
    unipileMessageId: msg.id,
    direction: outbound ? "outbound" : "inbound",
    body: msg.text ?? "",
    sentAt: msg.timestamp ?? new Date().toISOString(),
    senderProviderId: msg.sender_id ?? null,
    status: msg.is_seen ? "seen" : msg.is_delivered ? "delivered" : "sent",
  });

  // Someone wrote to the prospect straight from LinkedIn: automation stops.
  // (Unibox replies are handed off by the executor; this catches the rest.)
  if (inserted && outbound) {
    await handOffIfSentByPerson(account, conversation, msg.text ?? "", msg.timestamp ?? new Date().toISOString());
    // An answer in a conversation they replied in (from LinkedIn itself or a campaign step) goes to the ATS too.
    const { count: inboundCount } = await admin.from("messages").select("id", { count: "exact", head: true }).eq("conversation_id", conversation.id).eq("direction", "inbound");
    if ((inboundCount ?? 0) > 0) {
      await logReplyToAts({ conversationId: conversation.id, direction: "outbound", messageKey: msg.id, text: msg.text ?? "", at: msg.timestamp ?? new Date().toISOString() });
      // Sent them a booking link (e.g. Andy's cal.com page): their reply stopped the hand-off step, so queue it now.
      await queueHandoffOnBookingLink({ conversationId: conversation.id, text: msg.text ?? "" });
      // Answered straight from LinkedIn: the Slack alert stops offering Send.
      await import("@/lib/inbox/draft-sent")
        .then((m) => m.closeIfRepliedOutside({ conversationId: conversation.id, senderName: account.display_name ?? null, at: msg.timestamp ?? new Date().toISOString() }))
        .catch((e) => logger.warn("inbox.slack_replied_outside_failed", { conversation: conversation.id, error: (e as Error).message }));
    }
  }

  if (inserted && !outbound) {
    await handleReply(account, conversation, msg);
    await queueAtlasOnReply({ workspaceId: account.workspace_id, accountId: account.id, prospectId: conversation.prospect_id, conversationId: conversation.id });
    const who = conversation.attendee_name ?? attendee.name ?? "A contact";
    await notifyWorkspace(account.workspace_id, {
      kind: "message_received",
      title: `New message from ${who}`,
      body: (msg.text ?? "").slice(0, 140),
      link: `/unibox?c=${conversation.id}`,
    });
    await recordActivity({ workspaceId: account.workspace_id, kind: "message_received", title: `Message received from ${who}`, accountId: account.id, conversationId: conversation.id, prospectId: conversation.prospect_id });
    await afterInboundReply({ conversationId: conversation.id, messageId: msg.id, text: msg.text ?? "", at: msg.timestamp ?? new Date().toISOString() });
  }
  return { stored: inserted, conversation };
}

/**
 * Loads the earlier LinkedIn messages of a conversation once: finds the
 * existing 1:1 chat with the person, then stores up to `maxPages` pages of its
 * messages. History is stored quietly: no unread counts, notifications, reply
 * handling or status changes. `history_loaded_at` is claimed first, so
 * concurrent opens make one lookup; on an error it is released for a retry.
 */
export async function loadChatHistory(conversationId: string, opts: { maxPages?: number } = {}): Promise<{ loaded: number; found: boolean; skipped?: string }> {
  const admin = createAdminClient();
  const { data: claimed } = await admin
    .from("conversations")
    .update({ history_loaded_at: new Date().toISOString() })
    .eq("id", conversationId)
    .is("history_loaded_at", null)
    .select("*");
  const c = claimed?.[0] as Conversation | undefined;
  if (!c) return { loaded: 0, found: false, skipped: "already loaded" };
  const { data: account } = await admin.from("linkedin_accounts").select("*").eq("id", c.account_id).single();
  const acc = account as LinkedInAccount | null;
  if (!acc) return { loaded: 0, found: false, skipped: "no account" };
  const { data: ws } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", c.workspace_id).maybeSingle();
  if (ws?.test_mode) return { loaded: 0, found: false, skipped: "test mode" }; // test mode never reads from LinkedIn

  try {
    const unipile = getUnipile();
    c.attendee_provider_id = await resolveConversationPerson(c, acc);
    let chatId = c.unipile_chat_id;
    if (!chatId) {
      const lookup = await unipile.getUserChat(acc.unipile_account_id, c.attendee_provider_id);
      const hit = lookup.data?.find((d) => d.has_history) ?? lookup.data?.[0];
      if (!hit) return { loaded: 0, found: false };
      chatId = hit.chat_id;
      const { data: other } = await admin.from("conversations").select("id").eq("account_id", acc.id).eq("unipile_chat_id", chatId).maybeSingle();
      if (!other) await admin.from("conversations").update({ unipile_chat_id: chatId }).eq("id", c.id);
    }

    let cursor: string | undefined;
    let loaded = 0;
    let newest: { at: string; body: string; direction: "inbound" | "outbound" } | null = null;
    for (let page = 0; page < (opts.maxPages ?? 3); page++) {
      const res = await unipile.listMessages(acc.unipile_account_id, chatId, { cursor, limit: 50 });
      const msgs = res.data.filter((m) => !m.is_event && !m.is_deleted && m.id);
      if (msgs.length) {
        const { data: have } = await admin.from("messages").select("unipile_message_id").eq("account_id", acc.id).in("unipile_message_id", msgs.map((m) => m.id));
        const known = new Set((have ?? []).map((h) => h.unipile_message_id as string));
        const rows = msgs
          .filter((m) => !known.has(m.id))
          .map((m) => {
            const outbound = Boolean(m.is_sender) || (acc.provider_id != null && m.sender_id === acc.provider_id);
            return {
              workspace_id: acc.workspace_id, conversation_id: c.id, account_id: acc.id, unipile_message_id: m.id,
              direction: outbound ? ("outbound" as const) : ("inbound" as const), body: m.text ?? "", sent_at: m.timestamp ?? new Date().toISOString(),
              sender_provider_id: m.sender_id ?? null, status: m.is_seen ? "seen" : m.is_delivered ? "delivered" : "sent",
            };
          });
        if (rows.length) {
          const { error } = await admin.from("messages").insert(rows);
          if (error) throw new Error(`history insert failed: ${error.message}`);
          loaded += rows.length;
          for (const r of rows) if (!newest || Date.parse(r.sent_at) > Date.parse(newest.at)) newest = { at: r.sent_at, body: r.body, direction: r.direction };
        }
      }
      cursor = res.next_cursor ?? undefined;
      if (!cursor || res.data.length === 0) break;
    }
    if (newest && (!c.last_message_at || Date.parse(newest.at) > Date.parse(c.last_message_at))) {
      const patch: Record<string, unknown> = { last_message_at: newest.at, last_message_preview: newest.body.slice(0, 160), last_message_direction: newest.direction };
      // A conversation with no messages yet was only "active" because someone opened it: sort it
      // by its real latest activity (this history, or an accepted invitation) instead.
      if (!c.last_message_at) patch.last_activity_at = new Date(Math.max(Date.parse(newest.at), c.new_connection_at ? Date.parse(c.new_connection_at) : 0)).toISOString();
      await admin.from("conversations").update(patch).eq("id", c.id);
    }
    return { loaded, found: true };
  } catch (e) {
    await admin.from("conversations").update({ history_loaded_at: null }).eq("id", c.id);
    logger.warn("inbox.history_failed", { conversation: c.id, error: (e as Error).message });
    throw e;
  }
}

/**
 * A conversation opened for someone from a network list can carry the
 * placeholder id 'pub:<public identifier>'. Swaps it for the person's real
 * LinkedIn id (one profile read) on the conversation and the team network, so
 * nothing is ever sent to a placeholder. Returns the id to use.
 */
export async function resolveConversationPerson(c: Pick<Conversation, "id" | "workspace_id" | "attendee_provider_id">, acc: Pick<LinkedInAccount, "id" | "unipile_account_id">): Promise<string> {
  if (!c.attendee_provider_id) throw new Error("This conversation isn't on LinkedIn");
  if (!c.attendee_provider_id.startsWith("pub:")) return c.attendee_provider_id;
  // Imported lazily: connections.ts imports this module.
  const { resolvePlaceholderPerson } = await import("./connections");
  const person = await resolvePlaceholderPerson(c.workspace_id, acc.unipile_account_id, c.attendee_provider_id);
  if (!person) throw new Error("LinkedIn couldn't find this person's profile");
  const patch: Record<string, unknown> = { attendee_provider_id: person.id };
  if (person.avatarUrl) patch.attendee_avatar_url = person.avatarUrl;
  if (person.headline) patch.attendee_headline = person.headline;
  const { error } = await createAdminClient().from("conversations").update(patch).eq("id", c.id);
  if (error) throw new Error(`There is already a conversation with this person on this account (${error.message})`);
  return person.id;
}
