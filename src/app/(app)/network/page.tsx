import type { Metadata } from "next";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { PageBody, PageHeader } from "@/components/shell/page";
import { findConnections, NETWORK_SORTS, NETWORK_STATUSES, type NetworkSort, type NetworkStatus } from "@/lib/network";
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

export default async function NetworkPage({ searchParams }: PageProps<"/network">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const filters = {
    q: str(sp.q).trim().slice(0, 100),
    headline: str(sp.headline).trim().slice(0, 100),
    location: str(sp.location).trim().slice(0, 100),
    industry: str(sp.industry).trim().slice(0, 100),
    teammate: str(sp.teammate),
    connected: CONNECTED[str(sp.connected)] ? str(sp.connected) : "",
    status: (NETWORK_STATUSES as readonly string[]).includes(str(sp.status)) ? str(sp.status) : "",
    shared: str(sp.shared) === "2" ? "2" : "",
    sort: (NETWORK_SORTS as readonly string[]).includes(str(sp.sort)) ? str(sp.sort) : "recent",
  };
  const page = Math.max(1, Number(sp.page) || 1);
  const range = filters.connected ? CONNECTED[filters.connected]() : {};
  const filtered = !!(filters.q || filters.headline || filters.location || filters.industry || filters.teammate || filters.connected || filters.status || filters.shared);

  const [{ total, people }, { data: accounts }, { data: ws }] = await Promise.all([
    findConnections(supabase, workspace.id, {
      query: filters.q || undefined,
      headline: filters.headline || undefined,
      location: filters.location || undefined,
      industry: filters.industry || undefined,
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
  ]);
  const accs = (accounts ?? []) as { id: string; display_name: string | null; relations_backfilled_at: string | null; relations_bootstrapped: boolean; status: string }[];
  const importing = accs.filter((a) => !a.relations_backfilled_at && a.status !== "removed").map((a) => a.display_name ?? "LinkedIn account");

  return (
    <PageBody className="max-w-7xl">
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
        canAct={hasRole(workspace.role, "member")}
      />
    </PageBody>
  );
}
