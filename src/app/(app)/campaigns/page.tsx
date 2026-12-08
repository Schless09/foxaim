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
    <PageBody className="max-w-none">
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
          <div className="hidden grid-cols-[minmax(0,3fr)_repeat(4,minmax(0,1fr))_160px] gap-4 border-b px-5 py-2.5 text-xs font-medium text-muted-foreground md:grid">
            <span>Campaign</span><span className="text-right">Prospects</span><span className="text-right">Invited</span><span className="text-right">Connected</span><span className="text-right">Replied</span><span>Senders</span>
          </div>
          {(campaigns as Campaign[]).map((c) => {
            const s = stats(c.id);
            const accs = (senders ?? []).filter((x) => x.campaign_id === c.id).map((x) => x.linkedin_accounts as unknown as { display_name: string | null; avatar_url: string | null });
            const pct = (n: number) => (s.total ? `${Math.round((n / s.total) * 100)}%` : "—");
            return (
              <Link key={c.id} href={c.status === "draft" ? `/campaigns/${c.id}/edit` : `/campaigns/${c.id}`} className="grid grid-cols-2 items-center gap-4 border-b px-5 py-3.5 last:border-0 hover:bg-muted/30 md:grid-cols-[minmax(0,3fr)_repeat(4,minmax(0,1fr))_160px]">
                <div className="col-span-2 min-w-0 md:col-span-1">
                  <div className="flex items-center gap-2"><span className="truncate font-medium" title={c.name}>{c.name}</span><CampaignStatusBadge status={c.status} /><AudienceBadge audience={c.audience} /></div>
                  <p className="text-xs text-muted-foreground">Created {formatDistanceToNowStrict(new Date(c.created_at), { addSuffix: true })}</p>
                </div>
                <Metric label="Prospects" value={s.total.toLocaleString()} />
                <Metric label="Invited" value={s.invited.toLocaleString()} />
                <Metric label="Connected" value={s.connected.toLocaleString()} sub={pct(s.connected)} />
                <Metric label="Replied" value={s.replied.toLocaleString()} sub={pct(s.replied)} />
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
