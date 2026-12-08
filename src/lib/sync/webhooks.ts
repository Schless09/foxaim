import "server-only";
/**
 * Unipile webhook pipeline:
 *   ingest  (HTTP handler, must answer < 5s): verify signature -> minimize ->
 *           persist idempotently (dedupe on event id) -> 200
 *   process (after() + cron backlog): route by event type, with retries and a
 *           dead-letter state after repeated failures.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { LinkedInAccount } from "@/lib/db/types";
import type { UnipileMessage, UnipileRelation, UnipileWebhookEvent } from "@/lib/unipile/types";
import { applyAccountStatus, completeHostedAuth, mapUnipileStatus } from "./accounts";
import { ingestUnipileMessage } from "./inbox";
import { detectAcceptanceFromMessage, recordNewConnection } from "./connections";
import { loadEmailAccount, routeEmailAccountEvent } from "./email-accounts";

const MAX_ATTEMPTS = 5;

/** Keep only fields we use (data minimization). */
export function minimizePayload(type: string, payload: unknown): Record<string, unknown> {
  const p = (payload ?? {}) as Record<string, unknown>;
  const pickUser = (u: unknown) => {
    const x = (u ?? {}) as Record<string, unknown>;
    return x.id ? { id: x.id, display_name: x.display_name, first_name: x.first_name, last_name: x.last_name, public_identifier: x.public_identifier, public_picture_url: x.public_picture_url, profile_url: x.profile_url, headline: x.headline } : null;
  };
  if (type === "message.new" || type === "message.update") {
    return { id: p.id, chat_id: p.chat_id, text: p.text, sender_id: p.sender_id, timestamp: p.timestamp, is_sender: p.is_sender, is_seen: p.is_seen, is_delivered: p.is_delivered, is_event: p.is_event, is_deleted: p.is_deleted, sender: pickUser(p.sender) };
  }
  if (type === "relation.new") {
    return { id: p.id, created_at: p.created_at, user: pickUser(p.user) };
  }
  if (type === "account.add" || type === "account.reconnect") {
    const a = (p.account ?? {}) as Record<string, unknown>;
    return { state: p.state, account: { id: a.id, status: a.status, provider: a.provider, name: a.name, is_locked: a.is_locked } };
  }
  if (type === "email.new") {
    const e = (p.email ?? {}) as Record<string, unknown>;
    const addr = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map((a) => ({ email: (a as { email?: unknown })?.email })).slice(0, 10);
    return {
      folder_id: p.folder_id,
      email: { id: e.id, thread_id: e.thread_id, subject: typeof e.subject === "string" ? e.subject.slice(0, 300) : null, date: e.date, from: addr(e.from), to: addr(e.to), snippet: typeof e.snippet === "string" ? e.snippet.slice(0, 300) : null, folders: e.folders },
    };
  }
  if (type === "email.new.bounce") {
    const e = (p.email ?? {}) as Record<string, unknown>;
    return { reason: p.reason, code: p.code, type: p.type, date: p.date, email: { id: e.id } };
  }
  if (type.startsWith("message.receipt")) return { chat_id: p.chat_id, message_id: p.message_id, timestamp: p.timestamp };
  if (type.startsWith("account.")) return { timestamp: p.timestamp, product: p.product, reason: p.reason };
  if (type === "chat.update") return { id: p.id, unread_count: p.unread_count, is_archived: p.is_archived };
  return {};
}

export async function ingestWebhookEvent(event: UnipileWebhookEvent): Promise<{ id: string | null; duplicate: boolean }> {
  const admin = createAdminClient();
  const { data: account } = event.account_id
    ? await admin.from("linkedin_accounts").select("id, workspace_id").eq("unipile_account_id", event.account_id).maybeSingle()
    : { data: null };
  // Mailbox events: tie them to the workspace (account_id references LinkedIn accounts only).
  const { data: mailbox } = event.account_id && !account
    ? await admin.from("email_accounts").select("workspace_id").eq("unipile_account_id", event.account_id).maybeSingle()
    : { data: null };
  const dedupeKey = event.id ? `unipile:${event.id}` : `unipile:${event.type}:${event.account_id}:${event.created_at}`;
  const { data, error } = await admin
    .from("webhook_events")
    .upsert(
      {
        dedupe_key: dedupeKey,
        event_type: event.type,
        unipile_account_id: event.account_id ?? null,
        workspace_id: account?.workspace_id ?? mailbox?.workspace_id ?? null,
        account_id: account?.id ?? null,
        payload: minimizePayload(event.type, event.payload),
      },
      { onConflict: "dedupe_key", ignoreDuplicates: true },
    )
    .select("id");
  if (error) throw new Error(`webhook persist failed: ${error.message}`);
  if (!data?.length) return { id: null, duplicate: true };
  return { id: data[0].id as string, duplicate: false };
}

export async function processWebhookEvent(id: string) {
  const admin = createAdminClient();
  // Claim: only one processor per event.
  const { data: claimed } = await admin
    .from("webhook_events")
    .update({ status: "processing" })
    .eq("id", id)
    .in("status", ["received", "failed"])
    .select("*")
    .maybeSingle();
  if (!claimed) return;
  try {
    const outcome = await route(claimed.event_type as string, claimed.unipile_account_id as string | null, claimed.payload as Record<string, unknown>);
    await admin.from("webhook_events").update({ status: outcome, processed_at: new Date().toISOString(), error: null, attempts: (claimed.attempts as number) + 1 }).eq("id", id);
  } catch (e) {
    const attempts = (claimed.attempts as number) + 1;
    await admin
      .from("webhook_events")
      .update({ status: attempts >= MAX_ATTEMPTS ? "dead" : "failed", error: (e as Error).message.slice(0, 500), attempts })
      .eq("id", id);
    logger.error("webhook.process_failed", { id, type: claimed.event_type, attempts, error: (e as Error).message });
  }
}

/** Cron backlog: received-but-unprocessed (e.g. after() was cut short) and failed retries. */
export async function processPendingWebhooks(limit = 50) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("webhook_events")
    .select("id")
    .in("status", ["received", "failed"])
    .lt("received_at", new Date(Date.now() - 30_000).toISOString())
    .order("received_at")
    .limit(limit);
  // Unstick events whose processor died mid-way.
  await admin.from("webhook_events").update({ status: "failed", error: "processing_timeout" }).eq("status", "processing").lt("received_at", new Date(Date.now() - 10 * 60_000).toISOString());
  for (const row of data ?? []) await processWebhookEvent(row.id as string);
  return { processed: data?.length ?? 0 };
}

async function loadAccount(unipileAccountId: string | null): Promise<LinkedInAccount | null> {
  if (!unipileAccountId) return null;
  const { data } = await createAdminClient().from("linkedin_accounts").select("*").eq("unipile_account_id", unipileAccountId).maybeSingle();
  return (data as LinkedInAccount) ?? null;
}

async function route(type: string, unipileAccountId: string | null, p: Record<string, unknown>): Promise<"processed" | "ignored"> {
  if (type === "account.add" || type === "account.reconnect") {
    const acc = p.account as { id?: string } | undefined;
    if (typeof p.state === "string" && acc?.id) {
      const r = await completeHostedAuth({ state: p.state, unipileAccountId: acc.id });
      return r.ok ? "processed" : "ignored";
    }
    return "ignored";
  }

  const account = await loadAccount(unipileAccountId);
  if (!account) {
    const mailbox = await loadEmailAccount(unipileAccountId);
    if (mailbox && !mailbox.deleted_at) return routeEmailAccountEvent(type, mailbox, p);
    return "ignored"; // not ours
  }
  if (account.deleted_at) return "ignored"; // removed

  if (type.startsWith("account.status.")) {
    const status = mapUnipileStatus({ status: type.replace("account.status.", "") as never });
    await applyAccountStatus(account, status, (p.reason as string) ?? null);
    return "processed";
  }
  if (type === "account.locked" || type === "account.unlocked") {
    await createAdminClient().from("linkedin_accounts").update({ is_locked: type === "account.locked" }).eq("id", account.id);
    return "processed";
  }
  if (type === "account.remove") {
    await applyAccountStatus(account, "removed", "removed in Unipile");
    return "processed";
  }

  if (type === "message.new") {
    const msg = p as unknown as UnipileMessage;
    const { conversation } = await ingestUnipileMessage(account, msg);
    // Accepted invitation with a note => LinkedIn opens a chat containing only our note.
    if (msg.is_sender && conversation?.attendee_provider_id && msg.text) {
      const { count } = await createAdminClient().from("messages").select("id", { count: "exact", head: true }).eq("conversation_id", conversation.id);
      if ((count ?? 0) <= 1) {
        await detectAcceptanceFromMessage(account, { chatId: msg.chat_id, text: msg.text, attendeeProviderId: conversation.attendee_provider_id, timestamp: msg.timestamp });
      }
    }
    return conversation ? "processed" : "ignored";
  }
  if (type === "message.update" || type === "message.receipt.read" || type === "message.receipt.delivery") {
    const messageId = (p.message_id ?? p.id) as string | undefined;
    if (!messageId) return "ignored";
    const status = type === "message.receipt.delivery" ? "delivered" : type === "message.receipt.read" || p.is_seen ? "seen" : null;
    if (status) await createAdminClient().from("messages").update({ status }).eq("account_id", account.id).eq("unipile_message_id", messageId).eq("direction", "outbound");
    return "processed";
  }
  if (type === "chat.update") {
    if (typeof p.unread_count === "number" && p.unread_count === 0 && p.id) {
      await createAdminClient().from("conversations").update({ unread_count: 0 }).eq("account_id", account.id).eq("unipile_chat_id", p.id as string);
    }
    return "processed";
  }
  if (type === "relation.new") {
    const rel = p as unknown as UnipileRelation;
    if (!rel.user?.id) return "ignored";
    await recordNewConnection({ account, user: rel.user, source: "webhook_relation", occurredAt: rel.created_at });
    return "processed";
  }
  return "ignored";
}
