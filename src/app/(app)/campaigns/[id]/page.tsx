import Link from "next/link";
import { notFound } from "next/navigation";
import { formatDistanceToNowStrict } from "date-fns";
import { Clock, Pencil } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type Campaign, type CampaignStep, type LinkedInAccount } from "@/lib/db/types";
import { Button } from "@/components/ui/button";
import { AudienceBadge, CampaignStatusBadge } from "@/components/status";
import { PageBody, Section } from "@/components/shell/page";
import { STEP_LABEL } from "@/lib/campaigns/sequence";
import { PersonAvatar } from "@/components/person-avatar";
import { CampaignControls } from "./controls";
import { SendersPanel } from "./senders-panel";
import { CampaignProspects } from "./prospects";
import { FirstDegreeBanner } from "./first-degree-banner";
import { createAdminClient } from "@/lib/supabase/admin";
import { findRecentContacts } from "@/lib/campaigns/recent-contact";
import { describeContactors, summarizeRecentContacts } from "@/lib/campaigns/recent-contact-summary";
import { describeTeammates, findTeamConnections, summarizeTeamConnections } from "@/lib/campaigns/team-connections";

export default async function CampaignPage({ params, searchParams }: PageProps<"/campaigns/[id]">) {
  const { id } = await params;
  const sp = await searchParams;
  const tab = sp.tab === "prospects" ? "prospects" : "overview";
  const { supabase, workspace } = await requirePageContext();
  const { data: c } = await supabase.from("campaigns").select("*").eq("id", id).eq("workspace_id", workspace.id).is("deleted_at", null).maybeSingle();
  if (!c) notFound();
  const campaign = c as Campaign;

  const [{ data: steps }, { data: senders }, { data: cps }, { data: logs }, { data: ownerRows }] = await Promise.all([
    supabase.from("campaign_steps").select("*").eq("campaign_id", id).order("position"),
    supabase.from("campaign_senders").select("account_id, is_paused, linkedin_accounts(*)").eq("campaign_id", id),
    supabase.from("campaign_prospects").select("id, status, connection_status, assigned_account_id, current_step, last_error, replied_at, connected_at, prospects(id, first_name, last_name, company, job_title, avatar_url, linkedin_url_normalized)").eq("campaign_id", id).order("created_at").limit(5000),
    supabase.from("sending_logs").select("id, account_id, action, outcome, message, created_at, detail, prospects(first_name, last_name)").eq("campaign_id", id).order("created_at", { ascending: false }).limit(40),
    supabase.from("campaign_owners").select("linkedin_accounts(id, display_name, avatar_url)").eq("campaign_id", id).order("created_at"),
  ]);
  const owners = (ownerRows ?? []).map((o) => o.linkedin_accounts as unknown as { id: string; display_name: string | null; avatar_url: string | null });

  const rows = (cps ?? []) as unknown as {
    id: string; status: string; connection_status: string; assigned_account_id: string | null; current_step: number; last_error: string | null;
    prospects: { id: string; first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; avatar_url: string | null; linkedin_url_normalized: string };
  }[];
  const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
  const total = rows.length;
  const invited = count((r) => r.connection_status === "pending" || r.connection_status === "connected");
  const connected = count((r) => r.connection_status === "connected");
  const replied = count((r) => r.status === "replied");
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");

  const senderViews = (senders ?? []).map((s) => {
    const a = s.linkedin_accounts as unknown as LinkedInAccount;
    const mine = rows.filter((r) => r.assigned_account_id === s.account_id);
    return {
      account: a,
      isPaused: s.is_paused as boolean,
      assigned: mine.length,
      invited: mine.filter((r) => r.connection_status !== "unknown" && r.connection_status !== "not_connected").length,
      connected: mine.filter((r) => r.connection_status === "connected").length,
      replied: mine.filter((r) => r.status === "replied").length,
      sent: (logs ?? []).filter((l) => l.account_id === s.account_id && (l.outcome === "success" || l.outcome === "simulated")).length,
    };
  });
  const canManage = hasRole(workspace.role, "manager");

  // Never-contacted prospects a teammate is already connected to (only matters
  // when this campaign would send them a connection request).
  let firstDegree: { count: number; teammates: string; stillSyncing: string[] } | null = null;
  const sendsInvites = ((steps ?? []) as CampaignStep[]).some((s) => s.action === "connection_request");
  if (sendsInvites && !["completed", "archived"].includes(campaign.status)) {
    const { data: fresh } = await supabase
      .from("campaign_prospects")
      .select("prospect_id, prospects(provider_id, public_identifier)")
      .eq("campaign_id", id)
      .eq("current_step", 0)
      .is("invited_at", null)
      .in("status", ["unassigned", "pending"])
      .limit(2000);
    if (fresh?.length) {
      const tc = await findTeamConnections(
        createAdminClient(),
        workspace.id,
        fresh.map((r) => {
          const p = r.prospects as unknown as { provider_id: string | null; public_identifier: string | null } | null;
          return { key: r.prospect_id as string, providerId: p?.provider_id, publicIdentifier: p?.public_identifier };
        }),
      );
      const s = summarizeTeamConnections(tc);
      if (s.count > 0) firstDegree = { count: s.count, teammates: describeTeammates(s), stillSyncing: s.still_syncing.map((a) => a.name) };
    }
  }

  // Not-yet-contacted prospects another account reached within the contact
  // cooldown: the send-time check will skip them unless they go to that account.
  let recentlyContacted: string | null = null;
  if (!["completed", "archived"].includes(campaign.status)) {
    const fresh = rows.filter((r) => r.current_step === 0 && (r.status === "unassigned" || r.status === "pending")).slice(0, 2000);
    if (fresh.length) {
      const recent = await findRecentContacts(createAdminClient(), workspace.id, fresh.map((r) => r.prospects.id));
      const senderIds = (senders ?? []).map((s) => s.account_id as string);
      const blocked = new Map(
        fresh
          .filter((r) => {
            const m = recent.matches.get(r.prospects.id);
            return m && (r.assigned_account_id ? r.assigned_account_id !== m.accountId : !senderIds.includes(m.accountId));
          })
          .map((r) => [r.prospects.id, recent.matches.get(r.prospects.id)!]),
      );
      if (blocked.size) {
        const s = summarizeRecentContacts(recent.days, blocked, []);
        recentlyContacted = `${s.count === 1 ? "1 prospect was" : `${s.count.toLocaleString()} prospects were`} contacted in the last ${s.days} days by another of your accounts (${describeContactors(s)}). So nobody hears from two of your accounts, this campaign will skip them when it's their turn.`;
      }
    }
  }

  return (
    <PageBody className="max-w-7xl">
      <div className="flex flex-wrap items-start justify-between gap-4 pb-6">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2"><h1 className="truncate text-xl font-semibold tracking-tight">{campaign.name}</h1><CampaignStatusBadge status={campaign.status} />{campaign.audience || !canManage || ["completed", "archived"].includes(campaign.status) ? <AudienceBadge audience={campaign.audience} /> : <Link href={`/campaigns/${id}/edit?step=1`} className="hover:opacity-80"><AudienceBadge audience={null} /></Link>}</div>
          <p className="text-sm text-muted-foreground">
            {campaign.description ?? "No description"}{campaign.launched_at ? ` · launched ${formatDistanceToNowStrict(new Date(campaign.launched_at), { addSuffix: true })}` : ""}
          </p>
        </div>
        {canManage && (
          <div className="flex gap-2">
            {!["completed", "archived"].includes(campaign.status) && <Button variant="outline" asChild><Link href={`/campaigns/${id}/edit`}><Pencil /> Edit</Link></Button>}
            <CampaignControls id={id} status={campaign.status} />
          </div>
        )}
      </div>

      {firstDegree && <FirstDegreeBanner campaignId={id} canManage={canManage} {...firstDegree} />}
      {recentlyContacted && (
        <Alert className="mb-6">
          <Clock />
          <AlertTitle>Some prospects were contacted recently by another account</AlertTitle>
          <AlertDescription>{recentlyContacted}</AlertDescription>
        </Alert>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-6">
        {[["Prospects", total.toLocaleString(), ""], ["Invited", invited.toLocaleString(), pct(invited, total)], ["Connected", connected.toLocaleString(), pct(connected, invited)], ["Replied", replied.toLocaleString(), pct(replied, total)], ["Handed off", count((r) => r.status === "handed_off").toLocaleString(), ""], ["Awaiting acceptance", count((r) => r.status === "waiting_connection").toLocaleString(), ""]].map(([l, v, sub]) => (
          <div key={l} className="rounded-xl border bg-card p-4">
            <p className="text-xs text-muted-foreground">{l}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{v}<span className="ml-1.5 text-xs font-normal text-muted-foreground">{sub}</span></p>
          </div>
        ))}
      </div>

      <div className="mb-4 flex gap-1 border-b">
        {(["overview", "prospects"] as const).map((t) => (
          <Link key={t} href={`/campaigns/${id}${t === "overview" ? "" : "?tab=prospects"}`} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium capitalize ${tab === t ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{t}</Link>
        ))}
      </div>

      {tab === "overview" ? (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="space-y-6">
            <SendersPanel campaignId={id} senders={senderViews} canManage={canManage} />
            <Section title="Recent activity">
              {(logs ?? []).length === 0 ? <p className="px-5 py-8 text-center text-sm text-muted-foreground">No actions yet.</p> : (
                <ul className="divide-y">
                  {(logs ?? []).map((l) => {
                    const p = l.prospects as unknown as { first_name: string | null; last_name: string | null } | null;
                    const acc = senderViews.find((s) => s.account.id === l.account_id)?.account;
                    return (
                      <li key={l.id} className="flex gap-3 px-5 py-2.5 text-sm">
                        <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${l.outcome === "failure" ? "bg-destructive" : l.outcome === "unknown" ? "bg-warning" : "bg-success"}`} />
                        <div className="min-w-0 flex-1">
                          <p><span className="font-medium">{STEP_LABEL[l.action as keyof typeof STEP_LABEL] ?? l.action}</span> to {[p?.first_name, p?.last_name].filter(Boolean).join(" ") || "prospect"} <span className="text-muted-foreground">via {acc?.display_name ?? "account"} · {l.outcome}</span></p>
                          {l.message && <p className="truncate text-xs text-muted-foreground">{l.message}</p>}
                          {l.outcome === "failure" && <p className="truncate text-xs text-destructive">{String((l.detail as { error?: string })?.error ?? "")}</p>}
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(new Date(l.created_at), { addSuffix: true })}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </div>
          <div className="space-y-6">
          <Section title="Relationship owners">
            {owners.length === 0 ? (
              <p className="px-5 py-4 text-sm text-muted-foreground">None. Add owners in the campaign&apos;s Senders step to ask them to connect from the Unibox.</p>
            ) : (
              <ul className="divide-y">
                {owners.map((o) => (
                  <li key={o.id} className="flex items-center gap-2 px-5 py-2.5 text-sm"><PersonAvatar name={o.display_name} src={o.avatar_url} className="size-6" />{o.display_name ?? "Account"}</li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Sequence">
            <ol className="divide-y">
              {((steps ?? []) as CampaignStep[]).map((s, i) => (
                <li key={s.id} className="px-5 py-3">
                  <p className="text-sm font-medium">{i + 1}. {STEP_LABEL[s.action]}</p>
                  <p className="text-xs text-muted-foreground">
                    {i === 0 ? "Immediately" : `${Math.floor(s.delay_minutes / 1440)}d ${Math.floor((s.delay_minutes % 1440) / 60)}h later`} · {rows.filter((r) => r.current_step === i && ["pending", "in_progress", "waiting_connection"].includes(r.status)).length} at this step
                  </p>
                  {s.body && <p className="mt-1 line-clamp-2 font-mono text-[11px] text-muted-foreground">{s.body}</p>}
                </li>
              ))}
            </ol>
          </Section>
          </div>
        </div>
      ) : (
        <CampaignProspects
          campaignId={id}
          rows={rows.map((r) => ({ id: r.id, status: r.status, connection: r.connection_status, assigned: r.assigned_account_id, step: r.current_step, error: r.last_error, prospect: r.prospects }))}
          senders={senderViews.map((s) => ({ id: s.account.id, name: s.account.display_name ?? "Account" }))}
          canManage={canManage}
        />
      )}
    </PageBody>
  );
}
