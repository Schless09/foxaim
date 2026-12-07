import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { getUnipile } from "@/lib/unipile";
import type { LinkedInAccount } from "@/lib/db/types";
import type { UnipileUser } from "@/lib/unipile/types";
import { attendeeFromUser, upsertConversation } from "./inbox";
import { applyAccept } from "@/lib/campaigns/transitions";
import { normalizePublicIdentifier } from "./normalize";
import { isTrackedContact, keepTrackedContacts } from "./contact-scope";

export { normalizePublicIdentifier } from "./normalize";

/**
 * People loaded from a workspace's network list (supabase/migrations/
 * 20261210000001_network_list.sql) have no LinkedIn member id yet, so their
 * relations use 'pub:<public identifier>'. Never send one to LinkedIn.
 */
export const PLACEHOLDER_PREFIX = "pub:";
export const isPlaceholderProviderId = (id: string | null | undefined) => !!id && id.startsWith(PLACEHOLDER_PREFIX);

/**
 * Drops a removed account's imported connections, so it stops counting in the
 * team network (the network_people triggers refresh those people) and in
 * "a teammate is already connected" checks. The import state is reset too, so
 * if the same account is added back it imports its connections from scratch.
 */
export async function forgetAccountConnections(accountId: string, db = createAdminClient()) {
  const { error } = await db.from("linkedin_relations").delete().eq("account_id", accountId);
  if (error) throw new Error(`forget connections failed: ${error.message}`);
  await db
    .from("linkedin_accounts")
    .update({ relations_bootstrapped: false, last_relations_sync_at: null, relations_backfill_cursor: null, relations_backfilled_at: null, relations_backfill_next_at: null })
    .eq("id", accountId);
}

/** Whether the workspace supplies its team network as a list (no bulk import, list people only). */
export async function hasNetworkList(workspaceId: string): Promise<boolean> {
  const { count, error } = await createAdminClient().from("network_list").select("workspace_id", { count: "exact", head: true }).eq("workspace_id", workspaceId).limit(1);
  if (error) throw new Error(`network list check failed: ${error.message}`);
  return (count ?? 0) > 0;
}

/**
 * Swaps a list person's placeholder id for their real LinkedIn member id (one
 * profile read through `unipileAccountId`), everywhere the workspace stores
 * it. Returns the real id, or null if LinkedIn has no such profile.
 */
export async function resolvePlaceholder(workspaceId: string, unipileAccountId: string, placeholder: string): Promise<string | null> {
  if (!isPlaceholderProviderId(placeholder)) return placeholder;
  return (await resolvePlaceholderPerson(workspaceId, unipileAccountId, placeholder))?.id ?? null;
}

/**
 * resolvePlaceholder, also returning the photo and headline the same profile
 * read gives (list people have no photo). Both are saved on the team network.
 */
export async function resolvePlaceholderPerson(workspaceId: string, unipileAccountId: string, placeholder: string): Promise<{ id: string; avatarUrl: string | null; headline: string | null } | null> {
  const admin = createAdminClient();
  const publicIdentifier = placeholder.slice(PLACEHOLDER_PREFIX.length);
  const profile = await getUnipile().getUserProfile(unipileAccountId, publicIdentifier);
  const real = profile?.id;
  if (!real) return null;
  const a = attendeeFromUser(profile as UnipileUser);
  const details: Record<string, unknown> = {};
  if (a?.avatarUrl) details.avatar_url = a.avatarUrl;
  if (a?.headline) details.headline = a.headline;
  const { data: rels } = await admin.from("linkedin_relations").select("account_id").eq("workspace_id", workspaceId).eq("provider_id", placeholder);
  for (const r of (rels ?? []) as { account_id: string }[]) {
    // An account may already hold the real id (e.g. from a webhook): then the placeholder just goes.
    const { error } = await admin.from("linkedin_relations").update({ provider_id: real, ...details, updated_at: new Date().toISOString() }).eq("account_id", r.account_id).eq("provider_id", placeholder);
    if (error) await admin.from("linkedin_relations").delete().eq("account_id", r.account_id).eq("provider_id", placeholder);
  }
  if (Object.keys(details).length) await admin.from("linkedin_relations").update(details).eq("workspace_id", workspaceId).eq("provider_id", real);
  const { error: posError } = await admin.from("profile_positions").update({ provider_id: real }).eq("workspace_id", workspaceId).eq("provider_id", placeholder);
  if (posError) await admin.from("profile_positions").delete().eq("workspace_id", workspaceId).eq("provider_id", placeholder);
  return { id: real, avatarUrl: a?.avatarUrl ?? null, headline: a?.headline ?? null };
}

/**
 * With a network list, only people on the list or in the workspace's prospects
 * join the team network. Without one, everyone does.
 */
export async function keepForNetwork<T extends { provider_id: string; public_identifier?: string | null }>(workspaceId: string, rows: T[]): Promise<T[]> {
  if (rows.length === 0 || !(await hasNetworkList(workspaceId))) return rows;
  const admin = createAdminClient();
  const pubs = [...new Set(rows.map((r) => r.public_identifier).filter(Boolean) as string[])];
  const pids = [...new Set(rows.map((r) => r.provider_id))];
  const [listed, byPub, byPid] = await Promise.all([
    pubs.length ? admin.from("network_list").select("public_identifier").eq("workspace_id", workspaceId).in("public_identifier", pubs) : Promise.resolve({ data: [] }),
    pubs.length ? admin.from("prospects").select("public_identifier").eq("workspace_id", workspaceId).is("deleted_at", null).in("public_identifier", pubs) : Promise.resolve({ data: [] }),
    admin.from("prospects").select("provider_id").eq("workspace_id", workspaceId).is("deleted_at", null).in("provider_id", pids),
  ]);
  const okPub = new Set([...(listed.data ?? []), ...(byPub.data ?? [])].map((r) => (r as { public_identifier: string }).public_identifier));
  const okPid = new Set((byPid.data ?? []).map((r) => (r as { provider_id: string }).provider_id));
  return rows.filter((r) => okPid.has(r.provider_id) || (!!r.public_identifier && okPub.has(r.public_identifier)));
}

/**
 * keepForNetwork, then the account's own contact scope: an account limited to
 * campaign and list contacts never stores anyone else in the team network.
 */
export async function keepForAccount<T extends { provider_id: string; public_identifier?: string | null }>(account: LinkedInAccount, rows: T[]): Promise<T[]> {
  return keepTrackedContacts(account, await keepForNetwork(account.workspace_id, rows));
}

/**
 * A linkedin_relations row with the person's profile details. Null details are
 * left out so a sparse payload (e.g. from a message webhook) never erases
 * names saved from a fuller one.
 */
export function relationRow(account: Pick<LinkedInAccount, "id" | "workspace_id">, user: UnipileUser, connectedAt?: string | null) {
  const a = attendeeFromUser(user);
  const row: Record<string, unknown> = {
    account_id: account.id,
    workspace_id: account.workspace_id,
    provider_id: user.id,
    updated_at: new Date().toISOString(),
  };
  const details: Record<string, unknown> = {
    public_identifier: normalizePublicIdentifier(user.public_identifier),
    first_name: user.first_name ?? null,
    last_name: user.last_name ?? null,
    display_name: a?.name ?? null,
    headline: a?.headline ?? null,
    profile_url: a?.profileUrl ?? null,
    avatar_url: a?.avatarUrl ?? null,
    location: typeof user.specifics?.location === "string" ? user.specifics.location : null,
    industry: typeof user.specifics?.industry === "string" ? user.specifics.industry : null,
    connected_at: connectedAt ?? null,
  };
  for (const [k, v] of Object.entries(details)) if (v !== null && v !== undefined && v !== "") row[k] = v;
  return row;
}

/**
 * The sender turned out to be connected already (a campaign tried to invite
 * someone in their network). That is not an acceptance: keep the relation for
 * the team network, but record no "new connection" event or notification.
 */
export async function recordExistingConnection(account: LinkedInAccount, user: UnipileUser) {
  if (!user.id) return;
  const relation = relationRow(account, user) as { provider_id: string; public_identifier?: string | null };
  if ((await keepForAccount(account, [relation])).length) {
    await createAdminClient().from("linkedin_relations").upsert(relation, { onConflict: "account_id,provider_id" });
  }
}

export type ConnectionSource = "webhook_relation" | "webhook_message" | "reconcile_relations" | "reconcile_profile";

/**
 * THE single path for "someone accepted a connection". Every detection method
 * (relation.new webhook, invitation-note message heuristic, relations
 * reconciliation, profile check) funnels here. Idempotent: the unique
 * (account_id, provider_id) constraint on connection_events means each
 * acceptance produces exactly one event and one notification.
 */
export async function recordNewConnection(args: {
  account: LinkedInAccount;
  user: UnipileUser;
  source: ConnectionSource;
  occurredAt?: string;
  chatId?: string | null;
}): Promise<{ created: boolean; conversationId?: string }> {
  const admin = createAdminClient();
  const { account, source } = args;
  const attendee = attendeeFromUser(args.user);
  if (!attendee) return { created: false };
  // An account limited to campaign and list contacts records nobody else: no
  // relation, conversation, event, activity or notification.
  if (!(await isTrackedContact(account, { provider_id: attendee.providerId, public_identifier: attendee.publicIdentifier }))) {
    logger.info("connection.untracked", { account: account.id, source });
    return { created: false };
  }
  const occurredAt = args.occurredAt ?? new Date().toISOString();

  // New connections join the team network with their profile details (with a
  // network list, only people on it or in the workspace's prospects).
  const relation = relationRow(account, args.user, args.occurredAt ?? occurredAt) as { provider_id: string; public_identifier?: string | null };
  if ((await keepForAccount(account, [relation])).length) {
    await admin.from("linkedin_relations").upsert(relation, { onConflict: "account_id,provider_id" });
  }

  const conversation = await upsertConversation(account, attendee, args.chatId ?? null);

  // Locate the campaign enrollment this acceptance belongs to (same sender account).
  type CpRef = { id: string; campaign_id: string; status: string; current_step: number };
  let cp: CpRef | null = null;
  if (conversation.prospect_id) {
    const { data } = await admin
      .from("campaign_prospects")
      .select("id, campaign_id, status, current_step")
      .eq("prospect_id", conversation.prospect_id)
      .eq("assigned_account_id", account.id)
      .order("created_at", { ascending: false })
      .limit(1);
    cp = (data?.[0] as CpRef | undefined) ?? null;
  }

  const { data: inserted, error } = await admin
    .from("connection_events")
    .upsert(
      {
        workspace_id: account.workspace_id,
        account_id: account.id,
        provider_id: attendee.providerId,
        name: attendee.name ?? null,
        profile_url: attendee.profileUrl ?? null,
        avatar_url: attendee.avatarUrl ?? null,
        prospect_id: conversation.prospect_id,
        campaign_id: cp?.campaign_id ?? conversation.campaign_id,
        campaign_prospect_id: cp?.id ?? null,
        conversation_id: conversation.id,
        source,
        occurred_at: occurredAt,
      },
      { onConflict: "account_id,provider_id", ignoreDuplicates: true },
    )
    .select("id");
  if (error) throw new Error(`connection event insert failed: ${error.message}`);
  const created = (inserted?.length ?? 0) > 0;

  // Campaign progression is idempotent and only moves forward; the campaign's
  // acceptance trigger decides whether the sequence resumes or branches.
  let triggered: "branched" | "resumed" | "none" = "none";
  if (cp) {
    const { data: updated } = await admin
      .from("campaign_prospects")
      .update({ connection_status: "connected", connected_at: occurredAt })
      .eq("id", cp.id)
      .neq("connection_status", "connected")
      .select("id");
    if (updated?.length) triggered = await applyAccept(cp.id, occurredAt);
  }

  if (!created) return { created: false, conversationId: conversation.id };

  await admin
    .from("conversations")
    .update({ is_new_connection: true, new_connection_at: occurredAt, last_activity_at: new Date(Math.max(Date.parse(occurredAt), Date.parse(conversation.last_activity_at ?? occurredAt))).toISOString(), campaign_id: conversation.campaign_id ?? cp?.campaign_id ?? null })
    .eq("id", conversation.id);
  await admin.from("inbox_events").insert({
    workspace_id: account.workspace_id,
    conversation_id: conversation.id,
    kind: "new_connection",
    detail: { account_id: account.id, account_name: account.display_name, campaign_id: cp?.campaign_id ?? null, source, trigger: triggered },
    occurred_at: occurredAt,
  });

  let campaignName: string | null = null;
  if (cp) {
    const { data: camp } = await admin.from("campaigns").select("name").eq("id", cp.campaign_id).single();
    campaignName = (camp?.name as string) ?? null;
  }
  const who = attendee.name ?? "Someone";
  const via = account.display_name ?? "your LinkedIn account";
  await notifyWorkspace(account.workspace_id, {
    kind: "new_connection",
    title: `${who} accepted your connection request`,
    body: `On ${via}${campaignName ? ` · Campaign: ${campaignName}` : ""}`,
    link: `/unibox?c=${conversation.id}`,
  });
  await recordActivity({
    workspaceId: account.workspace_id,
    kind: "new_connection",
    title: `${who} connected with ${via}`,
    accountId: account.id,
    campaignId: cp?.campaign_id ?? null,
    prospectId: conversation.prospect_id,
    conversationId: conversation.id,
    occurredAt,
  });
  logger.info("connection.new", { account: account.id, source, campaign: cp?.campaign_id ?? null, trigger: triggered });
  return { created: true, conversationId: conversation.id };
}

/**
 * Detection path: when an invitation with a note is accepted, LinkedIn creates a
 * chat containing only that note (sent by us). We match the message text
 * against invitation jobs we actually sent to that person from that account.
 */
export async function detectAcceptanceFromMessage(account: LinkedInAccount, args: { chatId: string; text: string; attendeeProviderId: string; timestamp: string }) {
  const admin = createAdminClient();
  const { data: job } = await admin
    .from("sending_jobs")
    .select("id")
    .eq("account_id", account.id)
    .eq("action", "connection_request")
    .eq("status", "succeeded")
    .eq("target_provider_id", args.attendeeProviderId)
    .eq("rendered_message", args.text.trim())
    .limit(1)
    .maybeSingle();
  if (!job) return false;
  const { data: conv } = await admin
    .from("conversations")
    .select("id, attendee_name, attendee_avatar_url, attendee_profile_url")
    .eq("account_id", account.id)
    .eq("attendee_provider_id", args.attendeeProviderId)
    .maybeSingle();
  await recordNewConnection({
    account,
    user: { id: args.attendeeProviderId, display_name: conv?.attendee_name ?? null, public_picture_url: conv?.attendee_avatar_url ?? null, profile_url: conv?.attendee_profile_url ?? null },
    source: "webhook_message",
    occurredAt: args.timestamp,
    chatId: args.chatId,
  });
  return true;
}

/**
 * A connection LinkedIn dates before the account was added here already
 * existed: it is never a new acceptance. With a network list, the first sync
 * keeps only listed people, so later syncs meet the rest of an account's old
 * connections as unknown; without this check each one would be announced as
 * a new connection, timed at the sync.
 */
export function connectedBeforeAdded(account: Pick<LinkedInAccount, "created_at">, connectedAt: string | null | undefined): boolean {
  if (!connectedAt || !account.created_at) return false;
  const at = Date.parse(connectedAt);
  return Number.isFinite(at) && at < Date.parse(account.created_at);
}

/**
 * Fallback path (cron, a few times a day): diff the newest relations against
 * the set we already know. The first run only bootstraps the known set (no
 * events), so pre-existing connections are never announced as new; later runs
 * save connections dated before the account was added the same silent way.
 */
export async function reconcileRelations(account: LinkedInAccount, opts: { maxPages?: number } = {}) {
  const admin = createAdminClient();
  const unipile = getUnipile();
  const maxPages = opts.maxPages ?? 2;
  let cursor: string | undefined;
  let newCount = 0;
  let knownStreak = 0;

  for (let page = 0; page < maxPages; page++) {
    const res = await unipile.listRelations(account.unipile_account_id, { cursor, limit: 50 });
    const ids = res.data.map((r) => r.user?.id).filter(Boolean) as string[];
    if (ids.length === 0) break;
    const pubs = res.data.map((r) => normalizePublicIdentifier(r.user?.public_identifier)).filter(Boolean) as string[];
    const [{ data: known }, { data: knownPub }] = await Promise.all([
      admin.from("linkedin_relations").select("provider_id").eq("account_id", account.id).in("provider_id", ids),
      // People from a network list are stored under a placeholder id, so match them by public identifier too.
      pubs.length ? admin.from("linkedin_relations").select("public_identifier").eq("account_id", account.id).in("public_identifier", pubs) : Promise.resolve({ data: [] }),
    ]);
    const knownSet = new Set((known ?? []).map((k) => k.provider_id as string));
    const knownPubSet = new Set((knownPub ?? []).map((k) => (k as { public_identifier: string }).public_identifier));
    const bootstrap: Record<string, unknown>[] = [];
    for (const rel of res.data) {
      if (!rel.user?.id) continue;
      const pub = normalizePublicIdentifier(rel.user.public_identifier);
      if (knownSet.has(rel.user.id) || (pub && knownPubSet.has(pub))) {
        knownStreak++;
        continue;
      }
      knownStreak = 0;
      if (!account.relations_bootstrapped || connectedBeforeAdded(account, rel.created_at)) {
        bootstrap.push(relationRow(account, rel.user, rel.created_at));
      } else {
        const r = await recordNewConnection({ account, user: rel.user, source: "reconcile_relations", occurredAt: rel.created_at });
        if (r.created) newCount++;
      }
    }
    // The first run saves the newest connections silently (with a network list, only people on it).
    for (const row of await keepForAccount(account, bootstrap as { provider_id: string; public_identifier?: string | null }[])) {
      await admin.from("linkedin_relations").upsert(row, { onConflict: "account_id,provider_id" });
    }
    // Relations are returned newest first; a run of known ones means we're caught up.
    if (account.relations_bootstrapped && knownStreak >= 10) break;
    cursor = res.next_cursor ?? undefined;
    if (!cursor) break;
  }
  await admin
    .from("linkedin_accounts")
    .update({ relations_bootstrapped: true, last_relations_sync_at: new Date().toISOString() })
    .eq("id", account.id);
  return { newCount };
}

/**
 * Pacing of the full connection import. Unipile recommends at most 100 calls
 * per account per route per day and warns that polling relations every hour
 * or at fixed times looks automated. So each account gets its own schedule:
 * after a run, the next one is due 60 to 140 minutes later at a random
 * minute (the minutely engine tick picks it up), and each run reads 1 to 3
 * pages of 50. That averages ~14 runs and ~29 pages (~1,450 connections) a
 * day, and even the worst case (a run every 60 minutes reading 3 pages, 72
 * calls) plus the incremental sync stays under 100 calls a day.
 */
export const BACKFILL_MAX_PAGES_PER_RUN = 3;
export const BACKFILL_MIN_GAP_MINUTES = 60;
export const BACKFILL_MAX_GAP_MINUTES = 140;
export function backfillPagesThisRun(random = Math.random) {
  return 1 + Math.min(BACKFILL_MAX_PAGES_PER_RUN - 1, Math.floor(random() * BACKFILL_MAX_PAGES_PER_RUN));
}
/** When the next import run is due: a random 60 to 140 minutes after `from`. */
export function nextBackfillAt(from: number, random = Math.random) {
  const minutes = BACKFILL_MIN_GAP_MINUTES + random() * (BACKFILL_MAX_GAP_MINUTES - BACKFILL_MIN_GAP_MINUTES);
  return new Date(from + minutes * 60_000).toISOString();
}

/**
 * Called every engine tick: runs the connection import for accounts whose
 * random slot has come. An account seen for the first time is only given a
 * slot (a random minute within the next hour), so imports never line up with
 * the hourly sync. Each slot is claimed with a conditional update before any
 * LinkedIn call, so overlapping ticks never run the same account twice.
 */
export async function runDueBackfills(opts: { now?: number; random?: () => number; limit?: number } = {}) {
  const admin = createAdminClient();
  const now = opts.now ?? Date.now();
  const random = opts.random ?? Math.random;
  const { data: accounts, error } = await admin
    .from("linkedin_accounts")
    .select("*")
    .eq("status", "running")
    .eq("is_locked", false)
    .eq("relations_bootstrapped", true)
    .is("relations_backfilled_at", null)
    .is("deleted_at", null);
  if (error) throw new Error(`backfill accounts query failed: ${error.message}`);
  const summary = { scheduled: 0, ran: 0, added: 0, skippedForList: 0 };
  let budget = opts.limit ?? 3;
  for (const acc of (accounts ?? []) as LinkedInAccount[]) {
    // A workspace with a network list never bulk-imports: the list replaces it.
    if (await hasNetworkList(acc.workspace_id)) {
      await admin.from("linkedin_accounts").update({ relations_backfilled_at: new Date(now).toISOString(), relations_backfill_cursor: null }).eq("id", acc.id);
      summary.skippedForList++;
      continue;
    }
    const due = acc.relations_backfill_next_at;
    if (due && Date.parse(due) > now) continue;
    if (!due) {
      const slot = new Date(now + random() * 60 * 60_000).toISOString();
      await admin.from("linkedin_accounts").update({ relations_backfill_next_at: slot }).eq("id", acc.id).is("relations_backfill_next_at", null);
      summary.scheduled++;
      continue;
    }
    if (budget <= 0) break;
    const { data: ws } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", acc.workspace_id).maybeSingle();
    if (ws?.test_mode) continue; // test mode never reads from LinkedIn
    const { data: claimed } = await admin
      .from("linkedin_accounts")
      .update({ relations_backfill_next_at: nextBackfillAt(now, random) })
      .eq("id", acc.id)
      .eq("relations_backfill_next_at", due)
      .select("id");
    if (!claimed?.length) continue; // another tick took this slot
    budget--;
    try {
      const r = await backfillRelations(acc, { maxPages: backfillPagesThisRun(random) });
      summary.ran++;
      summary.added += r.added;
    } catch (e) {
      logger.warn("sync.backfill_failed", { account: acc.id, error: (e as Error).message });
    }
  }
  return summary;
}

/**
 * One-time import of an account's FULL connection list, so "is anyone on the
 * team already connected to this lead?" can be answered without a profile read
 * per lead. Resumable: the cursor is saved after every page, a few pages run
 * per cron tick, and `relations_backfilled_at` is set at the end. Afterwards
 * the incremental sync above keeps the set current.
 *
 * Rows are written silently (no connection events) with each person's profile
 * details, and existing rows are refreshed. A relation created after
 * the last incremental sync is left for reconcileRelations, which announces it
 * as a new connection; that keeps fresh acceptances from being swallowed here.
 */
export async function backfillRelations(account: LinkedInAccount, opts: { maxPages?: number } = {}) {
  const admin = createAdminClient();
  if (account.relations_backfilled_at || !account.relations_bootstrapped) return { done: !!account.relations_backfilled_at, added: 0 };
  const unipile = getUnipile();
  const maxPages = opts.maxPages ?? backfillPagesThisRun();
  const lastSync = account.last_relations_sync_at ? Date.parse(account.last_relations_sync_at) : null;
  let cursor = account.relations_backfill_cursor ?? undefined;
  let added = 0;

  for (let page = 0; page < maxPages; page++) {
    const res = await unipile.listRelations(account.unipile_account_id, { cursor, limit: 50 });
    const allRows = res.data
      .filter((r) => r.user?.id)
      .filter((r) => lastSync === null || !r.created_at || Date.parse(r.created_at) <= lastSync)
      .map((r) => relationRow(account, r.user, r.created_at));
    const rows = await keepTrackedContacts(account, allRows as (Record<string, unknown> & { provider_id: string; public_identifier?: string | null })[]);
    // Batch rows that carry the same columns: a mixed batch would null out any
    // column a row happens to lack. Existing rows get their details refreshed.
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const key = Object.keys(row).sort().join(",");
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const { error } = await admin.from("linkedin_relations").upsert(group, { onConflict: "account_id,provider_id" });
      if (error) throw new Error(`relations upsert failed: ${error.message}`);
      added += group.length;
    }
    cursor = res.next_cursor ?? undefined;
    if (!cursor || res.data.length === 0) {
      await admin.from("linkedin_accounts").update({ relations_backfill_cursor: null, relations_backfilled_at: new Date().toISOString() }).eq("id", account.id);
      return { done: true, added };
    }
    await admin.from("linkedin_accounts").update({ relations_backfill_cursor: cursor }).eq("id", account.id);
  }
  return { done: false, added };
}

/**
 * Fallback path: for invitations pending > 12h, check the profile's
 * network_distance directly. Capped per run because profile reads are limited,
 * and every read counts toward the account's daily action limit: when the
 * account has used its day, nothing is read.
 */
export async function checkPendingInvitations(account: LinkedInAccount, limit = 8) {
  const admin = createAdminClient();
  const cutoff = new Date(Date.now() - 12 * 3600_000).toISOString();
  const { data: pending } = await admin
    .from("campaign_prospects")
    .select("id, prospect_id, prospects(provider_id, public_identifier, first_name, last_name, avatar_url, linkedin_url)")
    .eq("assigned_account_id", account.id)
    .eq("connection_status", "pending")
    .lt("invited_at", cutoff)
    .order("invited_at", { ascending: true })
    .limit(limit);
  type PendingProspect = { provider_id: string | null; public_identifier: string | null; first_name: string | null; last_name: string | null; avatar_url: string | null; linkedin_url: string };
  const readable = (pending ?? []).filter((cp) => {
    const p = cp.prospects as unknown as PendingProspect | null;
    return Boolean(p?.provider_id ?? p?.public_identifier);
  });
  let found = 0;
  if (readable.length === 0) return { found, reads: 0 };
  const { data: granted, error: budgetError } = await admin.rpc("engine_consume_profile_reads", { p_account_id: account.id, p_wanted: readable.length });
  if (budgetError) throw new Error(`profile read budget failed: ${budgetError.message}`);
  const reads = Math.max(0, Number(granted ?? 0));
  const cps = readable.slice(0, reads);
  for (const cp of cps) {
    const p = cp.prospects as unknown as PendingProspect;
    const ident = (p.provider_id ?? p.public_identifier)!;
    try {
      const profile = await getUnipile().getUserProfile(account.unipile_account_id, ident);
      const distance = profile.specifics?.network_distance;
      if (distance === "FIRST_DEGREE") {
        const r = await recordNewConnection({
          account,
          user: { id: profile.id, display_name: profile.display_name ?? [p.first_name, p.last_name].filter(Boolean).join(" "), public_identifier: profile.public_identifier ?? p.public_identifier, public_picture_url: profile.public_picture_url ?? p.avatar_url, profile_url: profile.profile_url ?? p.linkedin_url },
          source: "reconcile_profile",
        });
        if (r.created) found++;
      } else if (profile.specifics?.relation_request_status === "IGNORED" || profile.specifics?.relation_request_status === "WITHDRAWN") {
        await admin.from("campaign_prospects").update({ connection_status: "not_connected", status: "completed", completed_at: new Date().toISOString(), last_error: `Invitation ${profile.specifics.relation_request_status.toLowerCase()}` }).eq("id", cp.id);
      }
    } catch (e) {
      logger.warn("connections.profile_check_failed", { account: account.id, error: (e as Error).message });
      break; // stop early on errors (likely rate limits)
    }
  }
  return { found, reads: cps.length };
}
