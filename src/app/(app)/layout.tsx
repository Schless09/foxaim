import { cookies } from "next/headers";
import { requirePageContext, getWorkspaces } from "@/lib/auth/context";
import { AppShell } from "@/components/shell/app-shell";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { user, workspace, supabase } = await requirePageContext();
  const workspaces = await getWorkspaces();
  const [{ data: settings }, { count: unreadNotifications }, { count: unreadInbox }, { data: profile }, { count: pendingDrafts }, { count: pendingHandoffs }] = await Promise.all([
    supabase.from("workspace_settings").select("test_mode, emergency_stop").eq("workspace_id", workspace.id).single(),
    supabase.from("notifications").select("id", { count: "exact", head: true }).eq("workspace_id", workspace.id).eq("user_id", user.id).is("read_at", null),
    supabase.from("conversations").select("id", { count: "exact", head: true }).eq("workspace_id", workspace.id).gt("unread_count", 0).neq("status", "archived"),
    supabase.from("profiles").select("full_name, email").eq("id", user.id).single(),
    supabase.from("ai_drafts").select("id", { count: "exact", head: true }).eq("workspace_id", workspace.id).eq("status", "pending"),
    supabase.from("handoffs").select("id", { count: "exact", head: true }).eq("workspace_id", workspace.id).eq("status", "pending"),
  ]);
  const collapsed = (await cookies()).get("fa_sidebar")?.value === "collapsed";
  return (
    <AppShell
      workspace={workspace}
      workspaces={workspaces}
      user={{ id: user.id, email: user.email ?? "", name: profile?.full_name ?? null }}
      testMode={Boolean(settings?.test_mode)}
      emergencyStop={Boolean(settings?.emergency_stop)}
      unreadNotifications={unreadNotifications ?? 0}
      unreadInbox={unreadInbox ?? 0}
      pendingDrafts={pendingDrafts ?? 0}
      pendingHandoffs={pendingHandoffs ?? 0}
      defaultCollapsed={collapsed}
    >
      {children}
    </AppShell>
  );
}
