/**
 * "Has one of our sender accounts contacted this person recently?"
 *
 * Mirrors engine_recent_contact (the send-time check in engine_claim_job) so
 * the app and the API can warn when prospects are added, and the scheduler can
 * hand each person to the account that already talks to them. The send-time
 * check stays the source of truth.
 *
 * Pass the service-role client: every query is explicitly scoped to `workspaceId`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { RecentContact } from "./recent-contact-summary";

const IN_CHUNK = 100;

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function fail(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

export type RecentContacts = {
  /** The workspace's cooldown in days; 0 means the check is off and `matches` is empty. */
  days: number;
  /** prospect id -> the most recent contact by a sender account within the cooldown */
  matches: Map<string, RecentContact>;
};

export async function findRecentContacts(db: SupabaseClient, workspaceId: string, prospectIds: string[], now = new Date()): Promise<RecentContacts> {
  const { data: settings, error } = await db.from("workspace_settings").select("contact_cooldown_days").eq("workspace_id", workspaceId).maybeSingle();
  fail(error);
  const days = (settings?.contact_cooldown_days as number | undefined) ?? 45;
  const matches = new Map<string, RecentContact>();
  const ids = [...new Set(prospectIds)];
  if (days <= 0 || ids.length === 0) return { days: Math.max(0, days), matches };
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();

  const latest = new Map<string, { accountId: string; at: string }>();
  const consider = (prospectId: string, accountId: string, at: string) => {
    if (at < since) return;
    const cur = latest.get(prospectId);
    if (!cur || at > cur.at) latest.set(prospectId, { accountId, at });
  };

  for (const part of chunks(ids)) {
    // Sends by Foxaim (invites, messages, InMails, Unibox replies). Owner requests don't count.
    const jobs = await db
      .from("sending_jobs")
      .select("prospect_id, account_id, claimed_at, created_at")
      .eq("workspace_id", workspaceId)
      .in("prospect_id", part)
      .eq("is_owner_request", false)
      .in("action", ["connection_request", "message", "inmail", "manual_message"])
      .in("status", ["executing", "succeeded", "unknown"])
      .or(`claimed_at.gte.${since},created_at.gte.${since}`);
    fail(jobs.error);
    for (const j of (jobs.data ?? []) as { prospect_id: string; account_id: string; claimed_at: string | null; created_at: string }[]) {
      consider(j.prospect_id, j.account_id, new Date(j.claimed_at ?? j.created_at).toISOString());
    }

    // Messages sent from the LinkedIn app arrive by webhook.
    const convs = await db.from("conversations").select("id, prospect_id").eq("workspace_id", workspaceId).in("prospect_id", part);
    fail(convs.error);
    const prospectOf = new Map(((convs.data ?? []) as { id: string; prospect_id: string }[]).map((c) => [c.id, c.prospect_id]));
    for (const cpart of chunks([...prospectOf.keys()])) {
      const msgs = await db
        .from("messages")
        .select("conversation_id, account_id, sent_at")
        .eq("workspace_id", workspaceId)
        .in("conversation_id", cpart)
        .eq("direction", "outbound")
        .gte("sent_at", since);
      fail(msgs.error);
      for (const m of (msgs.data ?? []) as { conversation_id: string; account_id: string; sent_at: string }[]) {
        consider(prospectOf.get(m.conversation_id)!, m.account_id, new Date(m.sent_at).toISOString());
      }
    }
  }
  if (latest.size === 0) return { days, matches };

  const accountIds = [...new Set([...latest.values()].map((l) => l.accountId))];
  const names = new Map<string, string>();
  for (const part of chunks(accountIds)) {
    const acc = await db.from("linkedin_accounts").select("id, display_name").eq("workspace_id", workspaceId).in("id", part);
    fail(acc.error);
    for (const a of (acc.data ?? []) as { id: string; display_name: string | null }[]) names.set(a.id, a.display_name ?? "another account");
  }
  for (const [pid, l] of latest) matches.set(pid, { accountId: l.accountId, name: names.get(l.accountId) ?? "another account", at: l.at });
  return { days, matches };
}

/** Same check keyed by normalized LinkedIn URL, for leads that may not be prospects yet. */
export async function findRecentContactsByUrl(db: SupabaseClient, workspaceId: string, urls: string[], now = new Date()): Promise<RecentContacts> {
  const urlOf = new Map<string, string>();
  for (const part of chunks([...new Set(urls)])) {
    const rows = await db.from("prospects").select("id, linkedin_url_normalized").eq("workspace_id", workspaceId).in("linkedin_url_normalized", part);
    fail(rows.error);
    for (const r of (rows.data ?? []) as { id: string; linkedin_url_normalized: string }[]) urlOf.set(r.id, r.linkedin_url_normalized);
  }
  const r = await findRecentContacts(db, workspaceId, [...urlOf.keys()], now);
  return { days: r.days, matches: new Map([...r.matches].map(([pid, m]) => [urlOf.get(pid)!, m])) };
}
