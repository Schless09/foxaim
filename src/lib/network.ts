/**
 * The team network: every LinkedIn connection of every account in the
 * workspace, one entry per person, with the teammates who know them, whether
 * they're already a prospect (and in which campaigns), any conversations, and
 * the company their headline names, matched to Wilbur company data. Reads the
 * stored network_people table (kept current by database triggers).
 *
 * Shared by the Network page (RLS-bound user client) and the public API / MCP
 * (service-role client), so every query is explicitly scoped to `workspaceId`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { UserFacingError } from "@/lib/actions";
import { FUNDING_STAGES, SIZE_BANDS, type FundingStage, type SizeBand } from "@/lib/companies/normalize";

export const NETWORK_STATUSES = ["not_in_foxaim", "prospect", "in_campaign", "not_in_campaign", "has_conversation", "no_conversation"] as const;
export type NetworkStatus = (typeof NETWORK_STATUSES)[number];
export const NETWORK_SORTS = ["recent", "oldest", "name", "most_shared"] as const;
export type NetworkSort = (typeof NETWORK_SORTS)[number];
export const MATCH_CONFIDENCES = ["high", "medium", "low"] as const;
export type MatchConfidence = (typeof MATCH_CONFIDENCES)[number];
export { FUNDING_STAGES, SIZE_BANDS, type FundingStage, type SizeBand };

export type NetworkQuery = {
  /** Name, headline or LinkedIn username. */
  query?: string;
  /** Words that must appear in the headline, e.g. a job title or company ("VP Sales", "Stripe"). */
  headline?: string;
  /** Words that must appear in the location, e.g. "San Francisco" or "Germany". */
  location?: string;
  /** Words that must appear in the industry, e.g. "Software". */
  industry?: string;
  /** Words that must appear in the current job title parsed from the headline, e.g. "VP Sales". */
  title?: string;
  /** Words that must appear in the current company (from the headline, or the matched company's name). */
  company?: string;
  /** Matched company's size bands. */
  company_size?: SizeBand[];
  /** Matched company's funding stages. */
  funding_stage?: FundingStage[];
  /** Words that must appear in the matched company's industries, e.g. "Software". */
  company_industry?: string;
  /** Only people whose company match is at least this confident. */
  min_match_confidence?: MatchConfidence;
  /** Only people whose matched company had a tech layoff (layoff tracker) announced on or after this date (ISO 8601). */
  company_layoffs_since?: string;
  /** With company_layoffs_since: count layoffs anywhere, not only Bay Area ones. */
  company_layoffs_anywhere?: boolean;
  linkedin_url?: string;
  /** Only people this teammate's LinkedIn account is connected to. */
  teammate_account_id?: string;
  /** Only people connected on or after / before these dates (ISO 8601). */
  connected_after?: string;
  connected_before?: string;
  /** Where they stand in Recruitcha GTM. */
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
  /** Current title and company parsed from the headline (null when the headline doesn't say). */
  title: string | null;
  company: {
    name: string | null;
    past_companies: string[];
    /** The company it was matched to, or null. Confidence: high (unique exact name), medium (exact name chosen by industry or location, or a very similar name), low (ambiguous). */
    match: {
      name: string | null;
      domain: string | null;
      linkedin_url: string | null;
      size: string | null;
      funding_stage: string | null;
      industries: string[];
      location: string | null;
      confidence: MatchConfidence;
    } | null;
  };
  profile_url: string | null;
  avatar_url: string | null;
  public_identifier: string | null;
  connected_at: string | null;
  teammates: { account_id: string; name: string }[];
  prospect: { id: string; campaigns: { campaign_id: string; name: string | null; status: string }[] } | null;
  conversations: { conversation_id: string; account_id: string; teammate: string; last_message_at: string | null }[];
};

type PersonRow = {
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
  title: string | null;
  company_name: string | null;
  past_companies: string[] | null;
  match_confidence: MatchConfidence | null;
  company_match_name: string | null;
  company_domain: string | null;
  company_linkedin_url: string | null;
  company_size_band: string | null;
  company_funding_stage: string | null;
  company_industries: string[] | null;
  company_location: string | null;
};

const COLUMNS =
  "provider_id, public_identifier, display_name, first_name, last_name, headline, location, industry, profile_url, avatar_url, first_connected_at, account_ids, " +
  "title, company_name, past_companies, match_confidence, company_match_name, company_domain, company_linkedin_url, company_size_band, company_funding_stage, company_industries, company_location";

/** Removes characters with meaning in PostgREST filter strings. */
const safeSearch = (q: string) => q.replace(/[,()%*_\\:"']/g, " ").trim().slice(0, 100);

function fail(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

/** Companies (market_companies ids) with a tech layoff announced on or after `since` (YYYY-MM-DD), Bay Area ones only unless `bayAreaOnly` is false. */
export async function companiesWithLayoffs(db: SupabaseClient, since: string, bayAreaOnly = true): Promise<string[]> {
  let q = db.from("layoff_events").select("matched_company_id").eq("tech", true).gte("announced_on", since).not("matched_company_id", "is", null);
  if (bayAreaOnly) q = q.eq("bay_area", true);
  const { data, error } = await q.limit(5000);
  fail(error);
  return [...new Set(((data ?? []) as { matched_company_id: string }[]).map((r) => r.matched_company_id))];
}

export async function findConnections(db: SupabaseClient, workspaceId: string, input: NetworkQuery): Promise<{ total: number; people: NetworkPerson[] }> {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  let q = db.from("network_people").select(COLUMNS, { count: "exact" }).eq("workspace_id", workspaceId);

  if (input.linkedin_url) {
    const parsed = parseLinkedInProfileUrl(input.linkedin_url);
    if (!parsed.ok) throw new UserFacingError(`linkedin_url: ${parsed.error}`);
    q = parsed.kind === "sales" ? q.eq("provider_id", parsed.publicIdentifier) : q.eq("public_identifier", parsed.publicIdentifier);
  }
  // Every word must appear, in any order: "vp sales stripe". Each column has a
  // trigram index, so these contains-searches stay fast on large networks.
  const words = (v: string | undefined) => (v ? safeSearch(v).split(/\s+/).filter(Boolean).slice(0, 6) : []);
  for (const w of words(input.query)) q = q.like("search_text", `%${w.toLowerCase()}%`);
  for (const w of words(input.headline)) q = q.ilike("headline", `%${w}%`);
  for (const w of words(input.location)) q = q.ilike("location", `%${w}%`);
  for (const w of words(input.industry)) q = q.ilike("industry", `%${w}%`);
  for (const w of words(input.title)) q = q.ilike("title", `%${w}%`);
  for (const w of words(input.company)) q = q.or(`company_name.ilike.*${w}*,company_match_name.ilike.*${w}*`);
  for (const w of words(input.company_industry)) q = q.ilike("company_industries_text", `%${w}%`);
  if (input.company_size?.length) q = q.in("company_size_band", input.company_size.filter((b) => (SIZE_BANDS as readonly string[]).includes(b)));
  if (input.funding_stage?.length) q = q.in("company_funding_stage", input.funding_stage.filter((f) => (FUNDING_STAGES as readonly string[]).includes(f)));
  switch (input.min_match_confidence) {
    case "high": q = q.eq("match_confidence", "high"); break;
    case "medium": q = q.in("match_confidence", ["high", "medium"]); break;
    case "low": q = q.not("match_confidence", "is", null); break;
  }
  if (input.teammate_account_id) q = q.contains("account_ids", [input.teammate_account_id]);
  const date = (v: string | undefined, label: string) => {
    if (!v) return null;
    const t = Date.parse(v);
    if (Number.isNaN(t)) throw new UserFacingError(`${label}: not a valid date`);
    return new Date(t).toISOString();
  };
  const layoffsSince = date(input.company_layoffs_since, "company_layoffs_since");
  if (layoffsSince) {
    const ids = await companiesWithLayoffs(db, layoffsSince.slice(0, 10), !input.company_layoffs_anywhere);
    if (!ids.length) return { total: 0, people: [] };
    q = q.in("matched_company_id", ids);
  }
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
  const rows = (data ?? []) as unknown as PersonRow[];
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
        title: r.title,
        company: {
          name: r.company_name,
          past_companies: r.past_companies ?? [],
          match: r.match_confidence
            ? {
                name: r.company_match_name,
                domain: r.company_domain,
                linkedin_url: r.company_linkedin_url,
                size: r.company_size_band,
                funding_stage: r.company_funding_stage,
                industries: r.company_industries ?? [],
                location: r.company_location,
                confidence: r.match_confidence,
              }
            : null,
        },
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
