/**
 * "Is anyone on the team already a 1st-degree connection of this lead?"
 *
 * Answered from linkedin_relations (each account's imported connection list),
 * so checking a batch of leads costs a couple of database queries and no
 * LinkedIn reads. The executor still verifies network distance at send time,
 * which covers connections made after the check and any gaps in the import.
 *
 * linkedin_relations is service-role only: pass the admin client as
 * `relationsDb`. Every query is explicitly scoped to `workspaceId`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const IN_CHUNK = 100;

export type LeadRef = {
  /** Caller's key for the lead (prospect id or normalized LinkedIn URL). */
  key: string;
  providerId?: string | null;
  publicIdentifier?: string | null;
};

export type TeamAccount = {
  accountId: string;
  name: string;
  /** False while the account's full connection list is still being imported. */
  synced: boolean;
  /** Can currently send (connected, not paused, not locked). */
  usable: boolean;
};

export type TeamConnections = {
  accounts: Map<string, TeamAccount>;
  /**
   * The workspace's primary ("alpha") sender, if set and still connected to the
   * workspace. Wins whenever it is one of several teammates connected to a lead.
   */
  primaryAccountId: string | null;
  /** lead key -> ids of team accounts connected to that lead */
  matches: Map<string, string[]>;
  /**
   * lead key -> the person as a teammate's imported connection list has them
   * (LinkedIn id, name, headline, picture). Fills in leads imported as bare URLs.
   */
  people: Map<string, ConnectedPerson>;
};

export type ConnectedPerson = { providerId: string; name: string | null; headline: string | null; avatarUrl: string | null };

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const lower = (v: string | null | undefined) => (v ? v.trim().toLowerCase() || null : null);

export async function findTeamConnections(relationsDb: SupabaseClient, workspaceId: string, leads: LeadRef[]): Promise<TeamConnections> {
  const { data: accRows, error } = await relationsDb
    .from("linkedin_accounts")
    .select("id, display_name, status, is_paused, is_locked, relations_backfilled_at")
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null);
  if (error) throw new Error(error.message);
  const accounts = new Map<string, TeamAccount>();
  for (const a of (accRows ?? []) as { id: string; display_name: string | null; status: string; is_paused: boolean; is_locked: boolean; relations_backfilled_at: string | null }[]) {
    if (a.status === "removed") continue;
    accounts.set(a.id, {
      accountId: a.id,
      name: a.display_name ?? "LinkedIn account",
      synced: !!a.relations_backfilled_at,
      usable: a.status === "running" && !a.is_paused && !a.is_locked,
    });
  }
  const { data: ws, error: wsError } = await relationsDb.from("workspace_settings").select("primary_sender_account_id").eq("workspace_id", workspaceId).maybeSingle();
  if (wsError) throw new Error(wsError.message);
  const primary = (ws?.primary_sender_account_id as string | null | undefined) ?? null;
  const primaryAccountId = primary && accounts.has(primary) ? primary : null;
  const matches = new Map<string, string[]>();
  const people = new Map<string, ConnectedPerson>();
  if (leads.length === 0 || accounts.size === 0) return { accounts, primaryAccountId, matches, people };

  // Index the leads by every identifier we can match on. Sales Navigator ids
  // are LinkedIn member ids, so public identifiers are also tried as provider ids.
  const byProvider = new Map<string, Set<string>>();
  const byPublic = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string | null | undefined, key: string) => {
    if (!k) return;
    const s = m.get(k) ?? new Set<string>();
    s.add(key);
    m.set(k, s);
  };
  for (const l of leads) {
    add(byProvider, l.providerId?.trim(), l.key);
    add(byProvider, l.publicIdentifier?.trim(), l.key);
    add(byPublic, lower(l.publicIdentifier), l.key);
  }

  type Rel = {
    account_id: string; provider_id: string; public_identifier: string | null;
    first_name: string | null; last_name: string | null; display_name: string | null; headline: string | null; avatar_url: string | null;
  };
  const hit = (keys: Set<string> | undefined, r: Rel) => {
    if (!keys || !accounts.has(r.account_id)) return;
    for (const k of keys) {
      const list = matches.get(k) ?? [];
      if (!list.includes(r.account_id)) list.push(r.account_id);
      matches.set(k, list);
      const name = r.display_name?.trim() || [r.first_name, r.last_name].filter((x) => x?.trim()).join(" ").trim() || null;
      const prev = people.get(k);
      // Prefer a real LinkedIn id and the most complete details any teammate has.
      if (!prev || (!prev.name && name) || (prev.providerId.startsWith("pub:") && !r.provider_id.startsWith("pub:"))) {
        people.set(k, { providerId: r.provider_id, name: name ?? prev?.name ?? null, headline: r.headline ?? prev?.headline ?? null, avatarUrl: r.avatar_url ?? prev?.avatarUrl ?? null });
      }
    }
  };
  const REL_COLS = "account_id, provider_id, public_identifier, first_name, last_name, display_name, headline, avatar_url";
  for (const part of chunks([...byProvider.keys()])) {
    const { data, error: e } = await relationsDb.from("linkedin_relations").select(REL_COLS).eq("workspace_id", workspaceId).in("provider_id", part);
    if (e) throw new Error(e.message);
    for (const r of (data ?? []) as Rel[]) hit(byProvider.get(r.provider_id), r);
  }
  for (const part of chunks([...byPublic.keys()])) {
    const { data, error: e } = await relationsDb.from("linkedin_relations").select(REL_COLS).eq("workspace_id", workspaceId).in("public_identifier", part);
    if (e) throw new Error(e.message);
    for (const r of (data ?? []) as Rel[]) hit(byPublic.get(lower(r.public_identifier) ?? ""), r);
  }
  return { accounts, primaryAccountId, matches, people };
}

/** Lead refs for existing prospects, by id. Unknown / other-workspace ids are dropped. */
export async function leadsForProspects(db: SupabaseClient, workspaceId: string, prospectIds: string[]): Promise<LeadRef[]> {
  const out: LeadRef[] = [];
  for (const part of chunks([...new Set(prospectIds)])) {
    const { data, error } = await db.from("prospects").select("id, provider_id, public_identifier").eq("workspace_id", workspaceId).is("deleted_at", null).in("id", part);
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as { id: string; provider_id: string | null; public_identifier: string | null }[]) {
      out.push({ key: p.id, providerId: p.provider_id, publicIdentifier: p.public_identifier });
    }
  }
  return out;
}

/**
 * Lead refs for import candidates, keyed by normalized LinkedIn URL. Picks up
 * the resolved LinkedIn id of prospects that already exist in the workspace.
 */
export async function leadsForCandidates(
  db: SupabaseClient,
  workspaceId: string,
  candidates: { linkedin_url_normalized: string; public_identifier: string | null }[],
): Promise<LeadRef[]> {
  const providerIds = new Map<string, string>();
  for (const part of chunks(candidates.map((c) => c.linkedin_url_normalized))) {
    const { data, error } = await db.from("prospects").select("linkedin_url_normalized, provider_id").eq("workspace_id", workspaceId).in("linkedin_url_normalized", part);
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as { linkedin_url_normalized: string; provider_id: string | null }[]) if (p.provider_id) providerIds.set(p.linkedin_url_normalized, p.provider_id);
  }
  return candidates.map((c) => ({ key: c.linkedin_url_normalized, providerId: providerIds.get(c.linkedin_url_normalized) ?? null, publicIdentifier: c.public_identifier }));
}

/**
 * Picks the teammate who should message a warm lead: someone connected to
 * them and able to send. Order: the workspace's primary sender, then
 * `preferred` accounts (e.g. senders already on the campaign), then the
 * lightest current load. Returns null if no connected account can send.
 */
export function pickConnectedSender(
  connected: string[],
  accounts: Map<string, Pick<TeamAccount, "usable">>,
  load: Map<string, number>,
  preferred: Set<string> = new Set(),
  primaryAccountId: string | null = null,
): string | null {
  const pool = connected.filter((id) => accounts.get(id)?.usable);
  if (!pool.length) return null;
  pool.sort(
    (a, b) =>
      Number(b === primaryAccountId) - Number(a === primaryAccountId) ||
      Number(preferred.has(b)) - Number(preferred.has(a)) ||
      (load.get(a) ?? 0) - (load.get(b) ?? 0) ||
      a.localeCompare(b),
  );
  return pool[0];
}

export type FirstDegreeSummary = {
  /** Leads already connected to at least one teammate. */
  count: number;
  /** ...of which at least one connected teammate is a sender on the campaign. */
  connected_to_campaign_sender: number;
  by_teammate: { account_id: string; name: string; count: number; is_campaign_sender: boolean; is_primary_sender: boolean }[];
  /** The workspace's primary sender (sends whenever it is connected to the lead and can send). */
  primary_sender: { account_id: string; name: string; usable: boolean } | null;
  /** Teammates whose connection list is still importing: matches may be incomplete. */
  still_syncing: { account_id: string; name: string }[];
};

/** Compact, agent/UI friendly summary of a team connection check. */
export function summarizeTeamConnections(tc: TeamConnections, campaignSenderIds: Iterable<string> = []): FirstDegreeSummary {
  const senders = new Set(campaignSenderIds);
  const per = new Map<string, number>();
  let viaSender = 0;
  for (const ids of tc.matches.values()) {
    if (ids.some((id) => senders.has(id))) viaSender++;
    for (const id of ids) per.set(id, (per.get(id) ?? 0) + 1);
  }
  return {
    count: tc.matches.size,
    connected_to_campaign_sender: viaSender,
    by_teammate: [...per.entries()]
      .map(([id, count]) => ({ account_id: id, name: tc.accounts.get(id)?.name ?? "LinkedIn account", count, is_campaign_sender: senders.has(id), is_primary_sender: id === tc.primaryAccountId }))
      .sort((a, b) => Number(b.is_primary_sender) - Number(a.is_primary_sender) || b.count - a.count || a.name.localeCompare(b.name)),
    primary_sender: tc.primaryAccountId
      ? { account_id: tc.primaryAccountId, name: tc.accounts.get(tc.primaryAccountId)!.name, usable: tc.accounts.get(tc.primaryAccountId)!.usable }
      : null,
    still_syncing: [...tc.accounts.values()].filter((a) => !a.synced).map((a) => ({ account_id: a.accountId, name: a.name })),
  };
}

/** "5 with Sarah, 3 with Mike" */
export function describeTeammates(s: Pick<FirstDegreeSummary, "by_teammate">): string {
  return s.by_teammate.map((t) => `${t.count} with ${t.name}${t.is_primary_sender ? " (primary sender)" : ""}`).join(", ");
}
