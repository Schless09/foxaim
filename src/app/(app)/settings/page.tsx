import type { Metadata } from "next";
import { formatDistanceToNowStrict, subDays } from "date-fns";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import Link from "next/link";
import { KeyRound } from "lucide-react";
import { appUrl, env } from "@/lib/env";
import { Button } from "@/components/ui/button";
import { PageBody, PageHeader, Section } from "@/components/shell/page";
import { Pill } from "@/components/status";
import { AiKnowledgeForm, EmergencyStop, ProfileForm, WorkspaceSettingsForm } from "./client";
import { WorkspaceLogoForm } from "./workspace-logo";
import { AtlasSettings, type AtlasConnectionView, type AtlasQueueView } from "./atlas";
import { createAdminClient } from "@/lib/supabase/admin";
import { InboxSettingsForm, InstantlyRoutes } from "./inbox";
import { isOperator, keyEnvNames } from "@/lib/operators";
import { ASHBY_KEY_ENV_RE } from "@/lib/ashby/client";
import { instantlyKeyEnvs } from "@/lib/instantly/client";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { supabase, workspace, user } = await requirePageContext();
  const ws = workspace.id;
  const since = subDays(new Date(), 1).toISOString();
  const isAdmin = hasRole(workspace.role, "admin");
  const { data: wsRow } = await supabase.from("workspaces").select("logo_data_url").eq("id", ws).maybeSingle();
  const logo = (wsRow?.logo_data_url as string | null | undefined) ?? null;
  const [{ data: settings }, { data: profile }, { data: accounts }, jobsUnknown, jobsDead, jobsScheduled, { data: webhooks }, { data: lastWebhook }] = await Promise.all([
    supabase.from("workspace_settings").select("*").eq("workspace_id", ws).single(),
    supabase.from("profiles").select("full_name, email").eq("id", user.id).single(),
    supabase.from("linkedin_accounts").select("id, display_name, status, last_relations_sync_at, last_success_at, last_error").eq("workspace_id", ws).is("deleted_at", null),
    supabase.from("sending_jobs").select("id", { count: "exact", head: true }).eq("workspace_id", ws).eq("status", "unknown"),
    supabase.from("sending_jobs").select("id", { count: "exact", head: true }).eq("workspace_id", ws).eq("status", "dead"),
    supabase.from("sending_jobs").select("id", { count: "exact", head: true }).eq("workspace_id", ws).eq("status", "scheduled"),
    isAdmin ? supabase.from("webhook_events").select("id, event_type, status, error, attempts, received_at").eq("workspace_id", ws).gte("received_at", since).order("received_at", { ascending: false }).limit(200) : Promise.resolve({ data: [] }),
    isAdmin ? supabase.from("webhook_events").select("received_at").eq("workspace_id", ws).order("received_at", { ascending: false }).limit(1) : Promise.resolve({ data: [] }),
  ]);
  // Atlas: the key itself never leaves the server.
  const canSeeAtlas = hasRole(workspace.role, "manager");
  let atlasConnection: AtlasConnectionView = null;
  let atlasQueue: AtlasQueueView = { counts: { pending: 0, synced: 0, failed: 0, skipped: 0 }, problems: [] };
  if (canSeeAtlas) {
    const admin = createAdminClient();
    const { data: conn } = await admin.from("atlas_connections").select("key_hint, atlas_user_email, enabled, candidate_list_id, contact_list_id, last_success_at, last_error").eq("workspace_id", ws).maybeSingle();
    if (conn) {
      atlasConnection = {
        keyHint: conn.key_hint as string, atlasUserEmail: conn.atlas_user_email as string, enabled: conn.enabled as boolean,
        candidateListId: conn.candidate_list_id as string | null, contactListId: conn.contact_list_id as string | null,
        lastSuccessAt: conn.last_success_at as string | null, lastError: conn.last_error as string | null,
      };
      const statuses = ["pending", "synced", "failed", "skipped"] as const;
      const counts = await Promise.all(statuses.map((st) => supabase.from("atlas_sync_items").select("id", { count: "exact", head: true }).eq("workspace_id", ws).eq("status", st)));
      const { data: problems } = await supabase
        .from("atlas_sync_items")
        .select("id, status, last_error, updated_at, prospects(first_name, last_name)")
        .eq("workspace_id", ws)
        .in("status", ["failed", "skipped"])
        .order("updated_at", { ascending: false })
        .limit(10);
      atlasQueue = {
        counts: Object.fromEntries(statuses.map((st, i) => [st, counts[i].count ?? 0])) as AtlasQueueView["counts"],
        problems: (problems ?? []).map((p) => {
          const pr = p.prospects as unknown as { first_name: string | null; last_name: string | null } | null;
          return { id: p.id as string, name: [pr?.first_name, pr?.last_name].filter(Boolean).join(" ") || "Prospect", status: p.status as string, error: p.last_error as string | null, at: p.updated_at as string };
        }),
      };
    }
  }
  const operator = isAdmin && isOperator(user.email);
  const { data: doverRow } = await createAdminClient().from("dover_connections").select("created_at, last_success_at, last_error, connected_by").eq("workspace_id", ws).maybeSingle();
  const { data: doverBy } = doverRow?.connected_by ? await createAdminClient().from("profiles").select("full_name, email").eq("id", doverRow.connected_by).maybeSingle() : { data: null };
  const dover = doverRow ? { connectedBy: doverBy?.full_name || doverBy?.email || null, connectedAt: doverRow.created_at as string, lastSuccessAt: doverRow.last_success_at as string | null, lastError: doverRow.last_error as string | null } : null;
  const { data: routes } = operator ? await createAdminClient().from("instantly_routes").select("id, key_env, mailbox").eq("workspace_id", ws).order("mailbox", { nullsFirst: true }) : { data: [] };
  const e = env();
  const wh = webhooks ?? [];
  const byStatus = (s: string) => wh.filter((w) => w.status === s).length;

  return (
    <PageBody className="max-w-4xl">
      <PageHeader title="Settings" description={`${workspace.name} · ${workspace.company_name}`} />
      <div className="space-y-6">
        <EmergencyStop active={Boolean(settings?.emergency_stop)} since={settings?.emergency_stop_at ?? null} canEngage={hasRole(workspace.role, "manager")} canRelease={isAdmin} />

        <Section title="Workspace" description="Applies to everyone in this workspace">
          <div className="p-5">
            <WorkspaceSettingsForm initial={{ test_mode: Boolean(settings?.test_mode), default_timezone: settings?.default_timezone ?? "UTC", webhook_retention_days: settings?.webhook_retention_days ?? 14, default_contact_scope: settings?.default_contact_scope === "campaign_and_list" ? "campaign_and_list" : "all", contact_cooldown_days: settings?.contact_cooldown_days ?? 15 }} canEdit={isAdmin} liveMode={e.UNIPILE_MODE === "live"} />
          </div>
        </Section>

        <Section title="Workspace logo" description="Your branding on pages you share, like LinkedIn connect links">
          <div className="p-5">
            <WorkspaceLogoForm logo={logo} name={workspace.name} canEdit={isAdmin} />
          </div>
        </Section>

        <Section
          title="AI knowledge"
          description="What AI-drafted messages may say: your company, offer, links, answers to common questions and tone. Used for every draft in this workspace, together with each campaign's brief."
        >
          <div className="p-5">
            <AiKnowledgeForm initial={(settings?.ai_knowledge as string) ?? ""} canEdit={hasRole(workspace.role, "manager")} updatedAt={(settings?.ai_knowledge_updated_at as string) ?? null} />
          </div>
        </Section>

        <Section title="Replies" description="Slack alerts for new replies, the CC list on email replies, and the ATS replies are logged to">
          <div className="p-5">
            <InboxSettingsForm
              initial={{ slack_channel: (settings?.slack_channel as string | null) ?? null, reply_cc: (settings?.reply_cc as string | null) ?? null, ashby_key_env: (settings?.ashby_key_env as string | null) ?? null }}
              canEdit={isAdmin}
              ashbyKeys={isAdmin ? keyEnvNames(ASHBY_KEY_ENV_RE) : []}
              dover={dover}
            />
          </div>
        </Section>

        {operator && (
          <Section title="Instantly mailboxes" description="Email replies to these mailboxes land in this workspace's Unibox. Platform operators only.">
            <div className="p-5">
              <InstantlyRoutes routes={(routes ?? []) as { id: string; key_env: string; mailbox: string | null }[]} keyEnvs={instantlyKeyEnvs()} />
            </div>
          </Section>
        )}

        <Section title="Your profile">
          <div className="p-5"><ProfileForm name={profile?.full_name ?? ""} email={profile?.email ?? user.email ?? ""} /></div>
        </Section>

        {hasRole(workspace.role, "manager") && (
          <Section
            title="API & AI assistants"
            description="Let Claude, Cursor, Codex or your own scripts read campaigns and add prospects"
            actions={<Button asChild size="sm" variant="outline"><Link href="/settings/api-keys"><KeyRound /> Manage API keys</Link></Button>}
          >
            <p className="px-5 py-4 text-sm text-muted-foreground">
              Create an API key, then connect it over MCP at <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{appUrl("/mcp")}</code> or use the REST API at <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{appUrl("/api/v1")}</code>. See the{" "}
              <Link href="/docs" target="_blank" className="font-medium text-foreground underline underline-offset-4">developer docs</Link>.
            </p>
          </Section>
        )}

        {canSeeAtlas && (
          <Section title="Atlas" description="When someone replies to outreach, add them to Atlas: recruiting replies as candidates, business development replies as contacts, with the conversation as a note">
            <AtlasSettings connection={atlasConnection} queue={atlasQueue} isAdmin={isAdmin} canRetry={canSeeAtlas} />
          </Section>
        )}

        <Section title="Integration health" description="Unipile connection, webhooks and background processing">
          <dl className="grid gap-x-6 gap-y-4 p-5 text-sm sm:grid-cols-3">
            <Item label="Unipile mode">{e.UNIPILE_MODE === "live" ? <Pill tone="green">Live</Pill> : <Pill tone="amber">Mock (no real LinkedIn calls)</Pill>}</Item>
            <Item label="Webhook signature">{e.UNIPILE_WEBHOOK_SECRET ? <Pill tone="green">Verified (HMAC)</Pill> : <Pill tone="amber">Not configured</Pill>}</Item>
            <Item label="Cron authentication">{e.CRON_SECRET ? <Pill tone="green">Configured</Pill> : <Pill tone="amber">Not configured</Pill>}</Item>
            <Item label="Last webhook">{lastWebhook?.[0] ? formatDistanceToNowStrict(new Date(lastWebhook[0].received_at as string), { addSuffix: true }) : isAdmin ? "None yet" : "—"}</Item>
            <Item label="Webhooks (24h)">{isAdmin ? `${byStatus("processed")} processed · ${byStatus("failed") + byStatus("dead")} failed · ${byStatus("ignored")} ignored` : "Admins only"}</Item>
            <Item label="Queue">{jobsScheduled.count ?? 0} scheduled · {jobsUnknown.count ?? 0} verifying · {jobsDead.count ?? 0} dead</Item>
          </dl>
          {(accounts ?? []).length > 0 && (
            <div className="border-t">
              <p className="px-5 pt-3 pb-1 text-xs font-medium text-muted-foreground">Account synchronization</p>
              <ul className="divide-y text-sm">
                {(accounts ?? []).map((a) => (
                  <li key={a.id as string} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5">
                    <span className="flex-1 font-medium">{(a.display_name as string) ?? "Account"}</span>
                    <span className="text-xs text-muted-foreground">status: {a.status as string}</span>
                    <span className="text-xs text-muted-foreground">connections checked {a.last_relations_sync_at ? formatDistanceToNowStrict(new Date(a.last_relations_sync_at as string), { addSuffix: true }) : "never"}</span>
                    <span className="text-xs text-muted-foreground">last success {a.last_success_at ? formatDistanceToNowStrict(new Date(a.last_success_at as string), { addSuffix: true }) : "never"}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {isAdmin && wh.some((w) => w.status === "failed" || w.status === "dead") && (
            <div className="border-t">
              <p className="px-5 pt-3 pb-1 text-xs font-medium text-destructive">Failed webhook events</p>
              <ul className="divide-y text-xs">
                {wh.filter((w) => w.status === "failed" || w.status === "dead").slice(0, 10).map((w) => (
                  <li key={w.id as string} className="flex gap-3 px-5 py-2">
                    <span className="font-mono">{w.event_type as string}</span>
                    <span className="flex-1 truncate text-muted-foreground">{(w.error as string) ?? ""}</span>
                    <span className="text-muted-foreground">{w.attempts as number} attempts · {w.status as string}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="border-t px-5 py-3 text-xs text-muted-foreground">
            New connections are detected from Unipile&apos;s relation.new webhook (which LinkedIn can delay by up to 6 hours), from the chat LinkedIn opens when an invitation with a note is accepted, and from periodic reconciliation a few times a day.
          </p>
        </Section>
      </div>
    </PageBody>
  );
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1">{children}</dd>
    </div>
  );
}
