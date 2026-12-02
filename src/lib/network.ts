/**
 * The team network: every LinkedIn connection of every account in the
 * workspace, one entry per person, with the teammates who know them, whether
 * they're already a prospect (and in which campaigns), and any conversations.
 *
 * Shared by the Network page (RLS-bound user client) and the public API / MCP
 * (service-role client), so every query is explicitly scoped to `workspaceId`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { UserFacingError } from "@/lib/actions";

export const NETWORK_STATUSES = ["not_in_foxaim", "prospect", "in_campaign", "not_in_campaign", "has_conversation", "no_conversation"] as const;
export type NetworkStatus = (typeof NETWORK_STATUSES)[number];
export const NETWORK_SORTS = ["recent", "oldest", "name", "most_shared"] as const;
export type NetworkSort = (typeof NETWORK_SORTS)[number];

export type NetworkQuery = {
  /** Name, headline or LinkedIn username. */
  query?: string;
  /** Words that must appear in the headline, e.g. a job title or company ("VP Sales", "Stripe"). */
  headline?: string;
  /** Words that must appear in the location, e.g. "San Francisco" or "Germany". */
  location?: string;
  /** Words that must appear in the industry, e.g. "Software". */
  industry?: string;
  linkedin_url?: string;
  /** Only people this teammate's LinkedIn account is connected to. */
  teammate_account_id?: string;
  /** Only people connected on or after / before these dates (ISO 8601). */
  connected_after?: string;
  connected_before?: string;
  /** Where they stand in FoxAim. */
  status?: NetworkStatus;
  /** Only people at least this many teammates are connected to (2 = shared connections). */
  min_teammates?: number;
  sort?: NetworkSort;
  limit?: number;
  offset?: number;
};

export type NetworkPerson = {
  provider_id: string;
  name: string | null;
  headline: string | null;
  location: string | null;
  industry: string | null;
  profile_url: string | null;
  avatar_url: string | null;
  public_identifier: string | null;
  connected_at: string | null;
  teammates: { account_id: string; name: string }[];
  prospect: { id: string; campaigns: { campaign_id: string; name: string | null; status: string }[] } | null;
  conversations: { conversation_id: string; account_id: string; teammate: string; last_message_at: string | null }[];
};

type ViewRow = {
  provider_id: string;
  public_identifier: string | null;
  display_name: string | null;
  first_name: string | null;
  last_name: string | null;
  headline: string | null;
  location: string | null;
  industry: string | null;
  profile_url: string | null;
  avatar_url: string | null;
  first_connected_at: string | null;
  account_ids: string[];
};

/** Removes characters with meaning in PostgREST filter strings. */
const safeSearch = (q: string) => q.replace(/[,()%*_\\:"']/g, " ").trim().slice(0, 100);

function fail(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

export async function findConnections(db: SupabaseClient, workspaceId: string, input: NetworkQuery): Promise<{ total: number; people: NetworkPerson[] }> {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  let q = db
    .from("team_network")
    .select("provider_id, public_identifier, display_name, first_name, last_name, headline, location, industry, profile_url, avatar_url, first_connected_at, account_ids", { count: "exact" })
    .eq("workspace_id", workspaceId);

  if (input.linkedin_url) {
    const parsed = parseLinkedInProfileUrl(input.linkedin_url);
    if (!parsed.ok) throw new UserFacingError(`linkedin_url: ${parsed.error}`);
    q = parsed.kind === "sales" ? q.eq("provider_id", parsed.publicIdentifier) : q.eq("public_identifier", parsed.publicIdentifier);
  }
  if (input.query) {
    const term = safeSearch(input.query);
    if (term) q = q.or(["display_name", "first_name", "last_name", "headline", "public_identifier"].map((c) => `${c}.ilike.*${term}*`).join(","));
  }
  // Every word must appear, in any order: "vp sales stripe".
  const words = (v: string | undefined) => (v ? safeSearch(v).split(/\s+/).filter(Boolean).slice(0, 6) : []);
  for (const w of words(input.headline)) q = q.ilike("headline", `%${w}%`);
  for (const w of words(input.location)) q = q.ilike("location", `%${w}%`);
  for (const w of words(input.industry)) q = q.ilike("industry", `%${w}%`);
  if (input.teammate_account_id) q = q.contains("account_ids", [input.teammate_account_id]);
  const date = (v: string | undefined, label: string) => {
    if (!v) return null;
    const t = Date.parse(v);
    if (Number.isNaN(t)) throw new UserFacingError(`${label}: not a valid date`);
    return new Date(t).toISOString();
  };
  const after = date(input.connected_after, "connected_after");
  const before = date(input.connected_before, "connected_before");
  if (after) q = q.gte("first_connected_at", after);
  if (before) q = q.lt("first_connected_at", before);
  switch (input.status) {
    case "not_in_foxaim": q = q.eq("is_prospect", false).eq("has_conversation", false); break;
    case "prospect": q = q.eq("is_prospect", true); break;
    case "in_campaign": q = q.eq("in_campaign", true); break;
    case "not_in_campaign": q = q.eq("in_campaign", false); break;
    case "has_conversation": q = q.eq("has_conversation", true); break;
    case "no_conversation": q = q.eq("has_conversation", false); break;
  }
  if (input.min_teammates && input.min_teammates > 1) q = q.gte("teammate_count", input.min_teammates);

  switch (input.sort ?? "recent") {
    case "oldest": q = q.order("first_connected_at", { ascending: true, nullsFirst: false }); break;
    case "name": q = q.order("sort_name", { ascending: true, nullsFirst: false }); break;
    case "most_shared": q = q.order("teammate_count", { ascending: false }).order("first_connected_at", { ascending: false, nullsFirst: false }); break;
    default: q = q.order("first_connected_at", { ascending: false, nullsFirst: false });
  }
  const { data, error, count } = await q.order("provider_id").range(offset, offset + limit - 1);
  fail(error);
  const rows = (data ?? []) as ViewRow[];
  if (rows.length === 0) return { total: count ?? 0, people: [] };

  const providerIds = rows.map((r) => r.provider_id);
  const pubs = rows.map((r) => r.public_identifier).filter((x): x is string => !!x);
  const [accounts, byProvider, byPublic, convs] = await Promise.all([
    db.from("linkedin_accounts").select("id, display_name").eq("workspace_id", workspaceId).is("deleted_at", null),
    db.from("prospects").select("id, provider_id, public_identifier").eq("workspace_id", workspaceId).is("deleted_at", null).in("provider_id", providerIds),
    pubs.length ? db.from("prospects").select("id, provider_id, public_identifier").eq("workspace_id", workspaceId).is("deleted_at", null).in("public_identifier", pubs) : Promise.resolve({ data: [], error: null }),
    db.from("conversations").select("id, account_id, attendee_provider_id, last_message_at").eq("workspace_id", workspaceId).in("attendee_provider_id", providerIds),
  ]);
  fail(accounts.error ?? byProvider.error ?? byPublic.error ?? convs.error);
  const accountName = new Map(((accounts.data ?? []) as { id: string; display_name: string | null }[]).map((a) => [a.id, a.display_name ?? "LinkedIn account"]));

  type P = { id: string; provider_id: string | null; public_identifier: string | null };
  const prospectFor = new Map<string, string>();
  for (const p of [...((byProvider.data ?? []) as P[]), ...((byPublic.data ?? []) as P[])]) {
    const row = rows.find((r) => (p.provider_id && r.provider_id === p.provider_id) || (p.public_identifier && r.public_identifier === p.public_identifier));
    if (row && !prospectFor.has(row.provider_id)) prospectFor.set(row.provider_id, p.id);
  }
  const prospectIds = [...new Set(prospectFor.values())];
  const enrollments = prospectIds.length
    ? await db.from("campaign_prospects").select("prospect_id, campaign_id, status").eq("workspace_id", workspaceId).in("prospect_id", prospectIds)
    : { data: [], error: null };
  fail(enrollments.error);
  const enr = (enrollments.data ?? []) as { prospect_id: string; campaign_id: string; status: string }[];
  const campaigns = enr.length
    ? await db.from("campaigns").select("id, name").eq("workspace_id", workspaceId).in("id", [...new Set(enr.map((e) => e.campaign_id))])
    : { data: [], error: null };
  fail(campaigns.error);
  const campaignName = new Map(((campaigns.data ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]));
  const conversations = (convs.data ?? []) as { id: string; account_id: string; attendee_provider_id: string; last_message_at: string | null }[];

  return {
    total: count ?? rows.length,
    people: rows.map((r) => {
      const pid = prospectFor.get(r.provider_id);
      return {
        provider_id: r.provider_id,
        name: r.display_name ?? ([r.first_name, r.last_name].filter(Boolean).join(" ") || null),
        headline: r.headline,
        location: r.location,
        industry: r.industry,
        profile_url: r.profile_url ?? (r.public_identifier ? `https://www.linkedin.com/in/${r.public_identifier}` : null),
        avatar_url: r.avatar_url,
        public_identifier: r.public_identifier,
        connected_at: r.first_connected_at,
        teammates: r.account_ids.filter((id) => accountName.has(id)).map((id) => ({ account_id: id, name: accountName.get(id)! })),
        prospect: pid
          ? { id: pid, campaigns: enr.filter((e) => e.prospect_id === pid).map((e) => ({ campaign_id: e.campaign_id, name: campaignName.get(e.campaign_id) ?? null, status: e.status })) }
          : null,
        conversations: conversations
          .filter((c) => c.attendee_provider_id === r.provider_id)
          .map((c) => ({ conversation_id: c.id, account_id: c.account_id, teammate: accountName.get(c.account_id) ?? "LinkedIn account", last_message_at: c.last_message_at })),
      };
    }),
  };
}
