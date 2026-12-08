import type { Metadata } from "next";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import { Plus, Send, X } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type Campaign } from "@/lib/db/types";
import { Button } from "@/components/ui/button";
import { AudienceBadge, CampaignStatusBadge } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";

export const metadata: Metadata = { title: "Campaigns" };

export default async function CampaignsPage({ searchParams }: PageProps<"/campaigns">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const showArchived = sp.archived === "1";
  let q = supabase.from("campaigns").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at", { ascending: false });
  const onlyActive = !showArchived && sp.status === "active";
  q = showArchived ? q.eq("status", "archived") : onlyActive ? q.eq("status", "active") : q.neq("status", "archived");
  const { data: campaigns } = await q;
  const ids = (campaigns ?? []).map((c) => c.id as string);
  const [{ data: cps }, { data: senders }] = await Promise.all([
    ids.length ? supabase.from("campaign_prospects").select("campaign_id, status, connection_status, replied_at").in("campaign_id", ids).limit(50000) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("campaign_senders").select("campaign_id, linkedin_accounts(display_name, avatar_url)").in("campaign_id", ids) : Promise.resolve({ data: [] }),
  ]);
  // Last successful action per campaign, so a stalled campaign stands out.
  const lastSent = new Map<string, string>(
    (
      await Promise.all(
        ids.map(async (id) => {
          const { data } = await supabase.from("sending_logs").select("created_at").eq("workspace_id", workspace.id).eq("campaign_id", id).eq("outcome", "success").order("created_at", { ascending: false }).limit(1);
          return [id, (data?.[0]?.created_at as string | undefined) ?? null] as const;
        }),
      )
    ).filter((x): x is readonly [string, string] => x[1] !== null),
  );
  const stats = (id: string) => {
    const rows = (cps ?? []).filter((r) => r.campaign_id === id);
    return {
      total: rows.length,
      invited: rows.filter((r) => r.connection_status === "pending" || r.connection_status === "connected").length,
      connected: rows.filter((r) => r.connection_status === "connected").length,
      replied: rows.filter((r) => Boolean(r.replied_at)).length,
    };
  };
  const canManage = hasRole(workspace.role, "manager");

  return (
    <PageBody>
      <PageHeader
        title="Campaigns"
        description="Sequences that run on the LinkedIn accounts you choose."
        actions={
          <>
            {onlyActive && <Button variant="outline" size="sm" asChild><Link href="/campaigns" title="Clear filter">Active only <X /></Link></Button>}
            <Button variant="ghost" size="sm" asChild><Link href={showArchived ? "/campaigns" : "/campaigns?archived=1"}>{showArchived ? "Show current" : "Show archived"}</Link></Button>
            {canManage && <Button asChild><Link href="/campaigns/new"><Plus /> New campaign</Link></Button>}
          </>
        }
      />
      {!campaigns?.length ? (
        <EmptyState icon={Send} title={showArchived ? "No archived campaigns" : onlyActive ? "No active campaigns" : "No campaigns yet"} description="Create a campaign, pick sender accounts, import prospects and build your sequence." action={canManage && !showArchived && <Button asChild><Link href="/campaigns/new"><Plus /> New campaign</Link></Button>} />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <div className="hidden grid-cols-[minmax(0,3fr)_repeat(4,minmax(0,1fr))_minmax(0,1.2fr)_160px] gap-4 border-b px-5 py-2.5 text-xs font-medium text-muted-foreground md:grid">
            <span>Campaign</span><span className="text-right">Prospects</span><span className="text-right">Invited</span><span className="text-right">Connected</span><span className="text-right">Replied</span><span className="text-right">Last sent</span><span>Senders</span>
          </div>
          {(campaigns as Campaign[]).map((c) => {
            const s = stats(c.id);
            const accs = (senders ?? []).filter((x) => x.campaign_id === c.id).map((x) => x.linkedin_accounts as unknown as { display_name: string | null; avatar_url: string | null });
            const pct = (n: number) => (s.total ? `${Math.round((n / s.total) * 100)}%` : "—");
            return (
              <Link key={c.id} href={c.status === "draft" ? `/campaigns/${c.id}/edit` : `/campaigns/${c.id}`} className="grid grid-cols-2 items-center gap-4 border-b px-5 py-3.5 last:border-0 hover:bg-muted/30 md:grid-cols-[minmax(0,3fr)_repeat(4,minmax(0,1fr))_minmax(0,1.2fr)_160px]">
                <div className="col-span-2 min-w-0 md:col-span-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="font-medium break-words">{c.name}</span><CampaignStatusBadge status={c.status} /><AudienceBadge audience={c.audience} /></div>
                  <p className="text-xs text-muted-foreground">Created {formatDistanceToNowStrict(new Date(c.created_at), { addSuffix: true })}</p>
                </div>
                <Metric label="Prospects" value={s.total.toLocaleString()} />
                <Metric label="Invited" value={s.invited.toLocaleString()} />
                <Metric label="Connected" value={s.connected.toLocaleString()} sub={pct(s.connected)} />
                <Metric label="Replied" value={s.replied.toLocaleString()} sub={pct(s.replied)} />
                <LastSent at={lastSent.get(c.id) ?? null} active={c.status === "active"} />
                <div className="flex -space-x-1.5">
                  {accs.slice(0, 4).map((a, i) => <PersonAvatar key={i} name={a?.display_name} src={a?.avatar_url} className="size-6 ring-2 ring-card" />)}
                  {accs.length > 4 && <span className="grid size-6 place-items-center rounded-full bg-muted text-[10px] ring-2 ring-card">+{accs.length - 4}</span>}
                  {accs.length === 0 && <span className="text-xs text-muted-foreground">None</span>}
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </PageBody>
  );
}

function Metric({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="md:text-right">
      <span className="text-xs text-muted-foreground md:hidden">{label} </span>
      <span className="font-medium tabular-nums">{value}</span>
      {sub && <span className="ml-1 text-xs text-muted-foreground">{sub}</span>}
    </div>
  );
}

/** When the campaign last sent anything. An active campaign quiet for over a day is flagged. */
function LastSent({ at, active }: { at: string | null; active: boolean }) {
  const stale = active && quietForADay(at);
  return (
    <div className="md:text-right">
      <span className="text-xs text-muted-foreground md:hidden">Last sent </span>
      <span className={stale ? "text-sm text-warning" : "text-sm text-muted-foreground"}>{at ? formatDistanceToNowStrict(new Date(at), { addSuffix: true }) : "Never"}</span>
    </div>
  );
}

function quietForADay(at: string | null) {
  return !at || Date.now() - Date.parse(at) > 24 * 3600_000;
}
