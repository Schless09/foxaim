import type { Metadata } from "next";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { PageBody, PageHeader } from "@/components/shell/page";
import { findConnections, MATCH_CONFIDENCES, NETWORK_SORTS, NETWORK_STATUSES, type FundingStage, type MatchConfidence, type NetworkSort, type NetworkStatus, type SizeBand } from "@/lib/network";
import { NetworkTable } from "./table";

export const metadata: Metadata = { title: "Network" };
const PAGE_SIZE = 50;
const DAY = 86400_000;
/** "Connected" filter presets -> date range. */
const CONNECTED: Record<string, () => { after?: string; before?: string }> = {
  "7d": () => ({ after: new Date(Date.now() - 7 * DAY).toISOString() }),
  "30d": () => ({ after: new Date(Date.now() - 30 * DAY).toISOString() }),
  "90d": () => ({ after: new Date(Date.now() - 90 * DAY).toISOString() }),
  "1y": () => ({ after: new Date(Date.now() - 365 * DAY).toISOString() }),
  older: () => ({ before: new Date(Date.now() - 365 * DAY).toISOString() }),
};
const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
/** "Company had layoffs" filter presets -> how many days back (Bay Area tech layoffs, lib/layoffs). */
const LAYOFFS: Record<string, { label: string; days: number }> = {
  "30d": { label: "Bay Area layoffs, last 30 days", days: 30 },
  "90d": { label: "Bay Area layoffs, last 90 days", days: 90 },
  "180d": { label: "Bay Area layoffs, last 6 months", days: 180 },
};
const layoffsSince = (preset: string) => (LAYOFFS[preset] ? new Date(Date.now() - LAYOFFS[preset].days * DAY).toISOString() : undefined);
/** Company size and funding presets -> the bands / stages they cover. */
const SIZE_PRESETS: Record<string, { label: string; bands: SizeBand[] }> = {
  startup: { label: "1-200 employees", bands: ["1-10", "11-50", "51-200"] },
  "1-10": { label: "1-10 employees", bands: ["1-10"] },
  "11-50": { label: "11-50 employees", bands: ["11-50"] },
  "51-200": { label: "51-200 employees", bands: ["51-200"] },
  "201-500": { label: "201-500 employees", bands: ["201-500"] },
  "501-1000": { label: "501-1,000 employees", bands: ["501-1000"] },
  "1001-5000": { label: "1,001-5,000 employees", bands: ["1001-5000"] },
  "5001+": { label: "5,001+ employees", bands: ["5001-10000", "10001+"] },
};
const FUNDING_PRESETS: Record<string, { label: string; stages: FundingStage[] }> = {
  early: { label: "Pre-seed to Series A", stages: ["pre_seed", "seed", "series_a"] },
  seed: { label: "Seed", stages: ["pre_seed", "seed"] },
  series_a: { label: "Series A", stages: ["series_a"] },
  series_b: { label: "Series B", stages: ["series_b"] },
  series_c: { label: "Series C", stages: ["series_c"] },
  later: { label: "Series D and later", stages: ["series_d_plus", "growth"] },
  public: { label: "Public", stages: ["public"] },
  private_equity: { label: "Private equity", stages: ["private_equity"] },
  bootstrapped: { label: "Bootstrapped", stages: ["bootstrapped"] },
};

export default async function NetworkPage({ searchParams }: PageProps<"/network">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const filters = {
    q: str(sp.q).trim().slice(0, 100),
    headline: str(sp.headline).trim().slice(0, 100),
    location: str(sp.location).trim().slice(0, 100),
    industry: str(sp.industry).trim().slice(0, 100),
    title: str(sp.title).trim().slice(0, 100),
    company: str(sp.company).trim().slice(0, 100),
    size: SIZE_PRESETS[str(sp.size)] ? str(sp.size) : "",
    funding: FUNDING_PRESETS[str(sp.funding)] ? str(sp.funding) : "",
    match: (MATCH_CONFIDENCES as readonly string[]).includes(str(sp.match)) ? str(sp.match) : "",
    teammate: str(sp.teammate),
    connected: CONNECTED[str(sp.connected)] ? str(sp.connected) : "",
    status: (NETWORK_STATUSES as readonly string[]).includes(str(sp.status)) ? str(sp.status) : "",
    shared: str(sp.shared) === "2" ? "2" : "",
    layoffs: LAYOFFS[str(sp.layoffs)] ? str(sp.layoffs) : "",
    sort: (NETWORK_SORTS as readonly string[]).includes(str(sp.sort)) ? str(sp.sort) : "recent",
  };
  const page = Math.max(1, Number(sp.page) || 1);
  const range = filters.connected ? CONNECTED[filters.connected]() : {};
  const filtered = !!(filters.q || filters.headline || filters.location || filters.industry || filters.title || filters.company || filters.size || filters.funding || filters.match || filters.teammate || filters.connected || filters.status || filters.shared || filters.layoffs);

  const [{ total, people }, { data: accounts }, { data: ws }, { data: stats }] = await Promise.all([
    findConnections(supabase, workspace.id, {
      query: filters.q || undefined,
      headline: filters.headline || undefined,
      location: filters.location || undefined,
      industry: filters.industry || undefined,
      title: filters.title || undefined,
      company: filters.company || undefined,
      company_size: filters.size ? SIZE_PRESETS[filters.size].bands : undefined,
      funding_stage: filters.funding ? FUNDING_PRESETS[filters.funding].stages : undefined,
      min_match_confidence: (filters.match || undefined) as MatchConfidence | undefined,
      company_layoffs_since: layoffsSince(filters.layoffs),
      teammate_account_id: filters.teammate || undefined,
      connected_after: range.after,
      connected_before: range.before,
      status: (filters.status || undefined) as NetworkStatus | undefined,
      min_teammates: filters.shared ? 2 : undefined,
      sort: filters.sort as NetworkSort,
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    }),
    supabase.from("linkedin_accounts").select("id, display_name, relations_backfilled_at, relations_bootstrapped, status").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at"),
    supabase.from("workspace_settings").select("primary_sender_account_id").eq("workspace_id", workspace.id).maybeSingle(),
    supabase.rpc("network_match_stats", { p_workspace: workspace.id }),
  ]);
  type Stat = { account_id: string; people: number; with_company: number; matched: number; high: number; pending: number };
  const accountStats = ((stats ?? []) as Stat[]);
  const accs = (accounts ?? []) as { id: string; display_name: string | null; relations_backfilled_at: string | null; relations_bootstrapped: boolean; status: string }[];
  const importing = accs.filter((a) => !a.relations_backfilled_at && a.status !== "removed").map((a) => a.display_name ?? "LinkedIn account");

  return (
    <PageBody>
      <PageHeader
        title="Network"
        description={`${total.toLocaleString()} ${filtered ? "matching people" : "people"} your team is connected to on LinkedIn. New connections are added automatically.`}
      />
      <NetworkTable
        people={people}
        total={total}
        page={page}
        pageSize={PAGE_SIZE}
        filters={filters}
        filtered={filtered}
        teammates={accs.map((a) => ({ id: a.id, name: a.display_name ?? "LinkedIn account" }))}
        primaryAccountId={(ws?.primary_sender_account_id as string | null | undefined) ?? null}
        importing={importing}
        matchStats={accs
          .map((a) => ({ name: a.display_name ?? "LinkedIn account", stat: accountStats.find((s) => s.account_id === a.id) }))
          .filter((a): a is { name: string; stat: Stat } => !!a.stat && a.stat.people > 0)
          .map(({ name, stat }) => ({ name, people: stat.people, withCompany: stat.with_company, matched: stat.matched, pending: stat.pending }))}
        sizeOptions={Object.entries(SIZE_PRESETS).map(([k, v]) => [k, v.label] as [string, string])}
        fundingOptions={Object.entries(FUNDING_PRESETS).map(([k, v]) => [k, v.label] as [string, string])}
        layoffOptions={Object.entries(LAYOFFS).map(([k, v]) => [k, v.label] as [string, string])}
        canAct={hasRole(workspace.role, "member")}
      />
    </PageBody>
  );
}
