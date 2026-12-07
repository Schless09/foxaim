import type { Metadata } from "next";
import Link from "next/link";
import { formatDistanceToNowStrict, startOfDay, subDays } from "date-fns";
import { ArrowRight, CircleAlert, Handshake, Inbox, MessageSquare, Pause, Play, Send, Unplug, UserPlus, Users, UserRoundCheck } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { Button } from "@/components/ui/button";
import { PageBody, PageHeader, Section } from "@/components/shell/page";
import { PersonAvatar } from "@/components/person-avatar";
import { hasRole } from "@/lib/db/types";

export const metadata: Metadata = { title: "Dashboard" };

const ACTIVITY_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  new_connection: Handshake,
  message_received: MessageSquare,
  message_sent: Send,
  campaign_started: Play,
  campaign_paused: Pause,
  campaign_completed: Send,
  account_disconnected: Unplug,
  account_error: CircleAlert,
  account_connected: UserRoundCheck,
  account_reconnected: UserRoundCheck,
};

export default async function DashboardPage() {
  const { supabase, workspace } = await requirePageContext();
  const ws = workspace.id;
  const today = startOfDay(new Date()).toISOString();
  const week = subDays(new Date(), 7).toISOString();
  const head = { count: "exact" as const, head: true };

  const [accounts, campaigns, prospects, newConnections, sentToday, replies, unread, activity, latestConnections] = await Promise.all([
    supabase.from("linkedin_accounts").select("id, display_name, avatar_url, status, is_paused, is_locked").eq("workspace_id", ws).is("deleted_at", null),
    supabase.from("campaigns").select("id", head).eq("workspace_id", ws).eq("status", "active").is("deleted_at", null),
    supabase.from("prospects").select("id", head).eq("workspace_id", ws).is("deleted_at", null),
    supabase.from("connection_events").select("id", head).eq("workspace_id", ws).gte("occurred_at", week),
    supabase.from("messages").select("id", head).eq("workspace_id", ws).eq("direction", "outbound").gte("sent_at", today),
    supabase.from("messages").select("id", head).eq("workspace_id", ws).eq("direction", "inbound").gte("sent_at", week),
    supabase.from("conversations").select("id", head).eq("workspace_id", ws).gt("unread_count", 0).neq("status", "archived"),
    supabase.from("activities").select("id, kind, title, created_at, conversation_id, campaign_id").eq("workspace_id", ws).order("created_at", { ascending: false }).limit(15),
    supabase.from("connection_events").select("id, name, avatar_url, occurred_at, conversation_id, account_id, campaigns(name)").eq("workspace_id", ws).order("occurred_at", { ascending: false }).limit(6),
  ]);

  const accs = accounts.data ?? [];
  const connected = accs.filter((a) => a.status === "running" && !a.is_locked).length;
  const attention = accs.filter((a) => a.status !== "running" || a.is_locked || a.is_paused);
  const accountName = new Map(accs.map((a) => [a.id as string, a.display_name as string | null]));

  const stats = [
    { label: "LinkedIn accounts", value: `${connected}/${accs.length}`, hint: "connected", href: "/accounts", icon: UserRoundCheck },
    { label: "Active campaigns", value: campaigns.count ?? 0, href: "/campaigns?status=active", icon: Send },
    { label: "Prospects", value: prospects.count ?? 0, href: "/prospects", icon: Users },
    { label: "New connections", value: newConnections.count ?? 0, hint: "last 7 days", href: "/unibox?f=new", icon: Handshake, accent: true },
    { label: "Messages sent", value: sentToday.count ?? 0, hint: "today", href: "/unibox?f=sent_today", icon: MessageSquare },
    { label: "Replies", value: replies.count ?? 0, hint: "last 7 days", href: "/unibox?f=replied", icon: Inbox },
    { label: "Unread", value: unread.count ?? 0, hint: "conversations", href: "/unibox?f=unread", icon: Inbox, accent: (unread.count ?? 0) > 0 },
  ];

  return (
    <PageBody>
      <PageHeader title={`Good ${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 18 ? "afternoon" : "evening"}`} description={`Here's what's happening in ${workspace.name}.`} />

      {accs.length === 0 && hasRole(workspace.role, "manager") && (
        <div className="mb-6 flex flex-wrap items-center gap-4 rounded-xl border border-brand/30 bg-brand/5 p-5">
          <UserPlus className="size-5 text-brand" />
          <div className="flex-1">
            <p className="font-medium">Connect your first LinkedIn account</p>
            <p className="text-sm text-muted-foreground">Then import prospects and launch a campaign. Your workspace starts in test mode, so nothing is sent until you go live.</p>
          </div>
          <Button asChild><Link href="/accounts">Connect account <ArrowRight /></Link></Button>
        </div>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {stats.map((s) => (
          <Link key={s.label} href={s.href} className="group rounded-xl border bg-card p-4 transition-colors hover:border-foreground/30 hover:bg-muted/40">
            <div className="flex items-center justify-between">
              <s.icon className={`size-4 ${s.accent ? "text-brand" : "text-muted-foreground"}`} />
              <ArrowRight className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
            <p className="mt-3 text-2xl font-semibold tabular-nums">{typeof s.value === "number" ? s.value.toLocaleString() : s.value}</p>
            <p className="text-xs text-muted-foreground">{s.label}{s.hint ? ` · ${s.hint}` : ""}</p>
          </Link>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Section title="Recent activity">
          {(activity.data ?? []).length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted-foreground">Activity from campaigns, inboxes and accounts shows up here.</p>
          ) : (
            <ul className="divide-y">
              {(activity.data ?? []).map((a) => {
                const Icon = ACTIVITY_ICON[a.kind as string] ?? CircleAlert;
                const href = a.conversation_id ? `/unibox?c=${a.conversation_id}` : a.campaign_id ? `/campaigns/${a.campaign_id}` : null;
                const body = (
                  <div className="flex items-center gap-3 px-5 py-3 hover:bg-muted/30">
                    <div className={`grid size-7 place-items-center rounded-full ${a.kind === "new_connection" ? "bg-brand/10 text-brand" : String(a.kind).startsWith("account_") && a.kind !== "account_connected" && a.kind !== "account_reconnected" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}><Icon className="size-3.5" /></div>
                    <p className="min-w-0 flex-1 truncate text-sm">{a.title as string}</p>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(new Date(a.created_at as string), { addSuffix: true })}</span>
                  </div>
                );
                return <li key={a.id as number}>{href ? <Link href={href}>{body}</Link> : body}</li>;
              })}
            </ul>
          )}
        </Section>

        <div className="space-y-6">
          {attention.length > 0 && (
            <Section title="Needs attention">
              <ul className="divide-y">
                {attention.map((a) => (
                  <li key={a.id as string}>
                    <Link href="/accounts" className="flex items-center gap-3 px-5 py-3 hover:bg-muted/30">
                      <PersonAvatar name={a.display_name as string} src={a.avatar_url as string} className="size-7" />
                      <span className="flex-1 truncate text-sm">{a.display_name as string}</span>
                      <span className="text-xs text-destructive">{a.is_locked ? "Locked" : a.status !== "running" ? (a.status === "disconnected" ? "Reconnect" : String(a.status)) : "Paused"}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          <Section title="Latest connections" actions={<Link href="/unibox?f=new" className="text-xs text-muted-foreground hover:text-foreground">View all</Link>}>
            {(latestConnections.data ?? []).length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">Accepted invitations appear here.</p>
            ) : (
              <ul className="divide-y">
                {(latestConnections.data ?? []).map((c) => (
                  <li key={c.id as string}>
                    <Link href={c.conversation_id ? `/unibox?c=${c.conversation_id}` : "/unibox?f=new"} className="flex items-center gap-3 px-5 py-3 hover:bg-muted/30">
                      <PersonAvatar name={c.name as string} src={c.avatar_url as string} className="size-8" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{(c.name as string) ?? "New connection"}</p>
                        <p className="truncate text-xs text-muted-foreground">
                          via {accountName.get(c.account_id as string) ?? "account"}{(c.campaigns as unknown as { name: string } | null)?.name ? ` · ${(c.campaigns as unknown as { name: string }).name}` : ""}
                        </p>
                      </div>
                      <span className="text-xs text-muted-foreground">{formatDistanceToNowStrict(new Date(c.occurred_at as string))}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </PageBody>
  );
}
