import type { Metadata } from "next";
import { UserRoundCheck } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type AccountSettings, type DailyUsage, type LinkedInAccount } from "@/lib/db/types";
import { daysAgoDate, localParts } from "@/lib/engine/window";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { ConnectAccountButton } from "./connect-button";
import { AccountCard, type AccountView } from "./account-card";
import { CallbackToast } from "./callback-toast";

export const metadata: Metadata = { title: "LinkedIn Accounts" };

export default async function AccountsPage({ searchParams }: PageProps<"/accounts">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const ws = workspace.id;
  const [{ data: accounts }, { data: settings }, { data: usage }, { data: senders }, { data: logs }, { data: wsSettings }] = await Promise.all([
    supabase.from("linkedin_accounts").select("*").eq("workspace_id", ws).is("deleted_at", null).order("created_at"),
    supabase.from("account_settings").select("*").eq("workspace_id", ws),
    supabase.from("account_daily_usage").select("*").eq("workspace_id", ws).gte("usage_date", daysAgoDate(2)),
    supabase.from("campaign_senders").select("account_id, is_paused, campaigns!inner(id, name, status)").eq("workspace_id", ws),
    supabase.from("sending_logs").select("id, account_id, action, outcome, created_at, detail").eq("workspace_id", ws).order("created_at", { ascending: false }).limit(300),
    supabase.from("workspace_settings").select("primary_sender_account_id").eq("workspace_id", ws).maybeSingle(),
  ]);
  const primaryId = (wsSettings?.primary_sender_account_id as string | null | undefined) ?? null;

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

  return (
    <PageBody>
      <CallbackToast connected={sp.connected === "1"} error={typeof sp.error === "string" ? sp.error : undefined} />
      <PageHeader
        title="LinkedIn Accounts"
        description="Accounts connected through secure hosted authentication. We never see or store LinkedIn passwords."
        actions={canManage && <ConnectAccountButton />}
      />
      {views.length === 0 ? (
        <EmptyState
          icon={UserRoundCheck}
          title="No LinkedIn accounts yet"
          description="Connect a LinkedIn account to start sending campaigns and syncing conversations into the Unibox."
          action={canManage && <ConnectAccountButton />}
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {views.map((v) => <AccountCard key={v.account.id} view={v} canManage={canManage} canAdmin={canAdmin} isPrimary={v.account.id === primaryId} />)}
        </div>
      )}
      <p className="mt-8 max-w-3xl text-xs text-muted-foreground">
        Daily limits and pacing are safeguards enforced by Foxaim on every action, across all campaigns that share an account. They are not
        LinkedIn-approved thresholds: what is safe varies by account age, history and activity. Start conservatively.
      </p>
    </PageBody>
  );
}
