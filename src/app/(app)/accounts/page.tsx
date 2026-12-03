import type { Metadata } from "next";
import { Mail, UserRoundCheck } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type AccountSettings, type DailyUsage, type EmailAccount, type LinkedInAccount } from "@/lib/db/types";
import { daysAgoDate, localParts } from "@/lib/engine/window";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { ConnectAccountButton } from "./connect-button";
import { AccountCard, type AccountView } from "./account-card";
import { CallbackToast } from "./callback-toast";
import { ConnectEmailButton, EmailAccountCard, type EmailAccountView } from "./email-accounts";
import { ShareConnectLinkButton, ShareLinkList, type ShareLinkView } from "./share-links";
import { connectLinkState, listConnectLinks } from "@/lib/accounts/connect-links";

export const metadata: Metadata = { title: "Accounts" };

export default async function AccountsPage({ searchParams }: PageProps<"/accounts">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const ws = workspace.id;
  const [{ data: accounts }, { data: settings }, { data: usage }, { data: senders }, { data: logs }, { data: wsSettings }, { data: mailboxes }, { data: mailUsage }, { data: mailCampaigns }, { data: mailLogs }] = await Promise.all([
    supabase.from("linkedin_accounts").select("*").eq("workspace_id", ws).is("deleted_at", null).order("created_at"),
    supabase.from("account_settings").select("*").eq("workspace_id", ws),
    supabase.from("account_daily_usage").select("*").eq("workspace_id", ws).gte("usage_date", daysAgoDate(2)),
    supabase.from("campaign_senders").select("account_id, is_paused, campaigns!inner(id, name, status)").eq("workspace_id", ws),
    supabase.from("sending_logs").select("id, account_id, action, outcome, created_at, detail").eq("workspace_id", ws).neq("action", "email").order("created_at", { ascending: false }).limit(300),
    supabase.from("workspace_settings").select("primary_sender_account_id").eq("workspace_id", ws).maybeSingle(),
    supabase.from("email_accounts").select("*").eq("workspace_id", ws).is("deleted_at", null).order("created_at"),
    supabase.from("email_daily_usage").select("email_account_id, usage_date, emails").eq("workspace_id", ws).gte("usage_date", daysAgoDate(2)),
    supabase.from("campaigns").select("id, name, email_account_id").eq("workspace_id", ws).is("deleted_at", null).in("status", ["draft", "active", "paused"]).not("email_account_id", "is", null),
    supabase.from("sending_logs").select("id, email_account_id, outcome, created_at, detail").eq("workspace_id", ws).eq("action", "email").order("created_at", { ascending: false }).limit(100),
  ]);
  const primaryId = (wsSettings?.primary_sender_account_id as string | null | undefined) ?? null;

  const emailViews: EmailAccountView[] = ((mailboxes ?? []) as EmailAccount[]).map((m) => {
    const today = localParts(new Date(), m.timezone ?? "UTC").date;
    return {
      account: m,
      sentToday: ((mailUsage ?? []).find((x) => x.email_account_id === m.id && x.usage_date === today)?.emails as number | undefined) ?? 0,
      campaigns: (mailCampaigns ?? []).filter((c) => c.email_account_id === m.id).map((c) => ({ id: c.id as string, name: c.name as string })),
      recent: (mailLogs ?? [])
        .filter((l) => l.email_account_id === m.id)
        .slice(0, 5)
        .map((l) => ({ id: l.id as number, outcome: l.outcome as string, created_at: l.created_at as string, subject: ((l.detail as { subject?: string } | null)?.subject ?? null) })),
    };
  });

  const views: AccountView[] = ((accounts ?? []) as LinkedInAccount[]).map((a) => {
    const s = (settings ?? []).find((x) => x.account_id === a.id) as AccountSettings;
    const today = localParts(new Date(), s?.timezone ?? "UTC").date;
    const u = ((usage ?? []) as DailyUsage[]).find((x) => x.account_id === a.id && x.usage_date === today) ?? null;
    const campaigns = (senders ?? [])
      .filter((x) => x.account_id === a.id)
      .map((x) => x.campaigns as unknown as { id: string; name: string; status: string })
      .filter((c) => c.status === "active");
    const mine = (logs ?? []).filter((l) => l.account_id === a.id);
    return {
      account: a,
      settings: s,
      usage: u,
      activeCampaigns: campaigns,
      recent: mine.slice(0, 6).map((l) => ({ id: l.id as number, action: l.action as string, outcome: l.outcome as string, created_at: l.created_at as string })),
      errors: mine.filter((l) => l.outcome === "failure").slice(0, 3).map((l) => ({ id: l.id as number, created_at: l.created_at as string, error: String((l.detail as { error?: string })?.error ?? "Unknown error") })),
    };
  });
  const canManage = hasRole(workspace.role, "manager");
  const canAdmin = hasRole(workspace.role, "admin");
  // Share links: managers only (service-role table). Show active ones and the last few ended ones.
  const shareLinks: ShareLinkView[] = canManage
    ? (await listConnectLinks(ws))
        .map((l) => ({ id: l.id, label: l.label, state: connectLinkState(l), uses: l.uses, max_uses: l.max_uses, expires_at: l.expires_at, created_at: l.created_at, last_used_at: l.last_used_at }))
        .filter((l, i, all) => l.state === "active" || all.slice(0, i).filter((x) => x.state !== "active").length < 5)
    : [];

  return (
    <PageBody>
      <CallbackToast connected={sp.connected === "1"} error={typeof sp.error === "string" ? sp.error : undefined} />
      <PageHeader
        title="Accounts"
        description="LinkedIn accounts and mailboxes connected through secure hosted authentication. We never see or store passwords."
        actions={canManage && <div className="flex flex-wrap gap-2"><ConnectEmailButton /><ShareConnectLinkButton /><ConnectAccountButton /></div>}
      />
      <h2 className="mb-3 text-sm font-medium">LinkedIn</h2>
      {views.length === 0 ? (
        <EmptyState
          icon={UserRoundCheck}
          title="No LinkedIn accounts yet"
          description="Connect a LinkedIn account to start sending campaigns and syncing conversations into the Unibox."
          action={canManage && <div className="flex flex-wrap justify-center gap-2"><ConnectAccountButton /><ShareConnectLinkButton /></div>}
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {views.map((v) => <AccountCard key={v.account.id} view={v} canManage={canManage} canAdmin={canAdmin} isPrimary={v.account.id === primaryId} />)}
        </div>
      )}
      <ShareLinkList links={shareLinks} />
      <div className="mt-10 mb-3 flex items-end justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium">Email</h2>
          <p className="text-xs text-muted-foreground">Google, Microsoft or IMAP mailboxes used by campaign email steps, for example to follow up as soon as a prospect accepts your invitation.</p>
        </div>
      </div>
      {emailViews.length === 0 ? (
        <EmptyState
          icon={Mail}
          title="No email accounts yet"
          description="Connect your work mailbox to add email steps to campaigns. Emails go out from your own address, inside each campaign's sending window."
          action={canManage && <ConnectEmailButton variant="default" />}
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {emailViews.map((v) => <EmailAccountCard key={v.account.id} view={v} canManage={canManage} canAdmin={canAdmin} />)}
        </div>
      )}
      <p className="mt-8 max-w-3xl text-xs text-muted-foreground">
        Daily limits and pacing are safeguards enforced by Recruitcha GTM on every action, across all campaigns that share an account. They are not
        LinkedIn-approved thresholds: what is safe varies by account age, history and activity. Start conservatively.
      </p>
    </PageBody>
  );
}
