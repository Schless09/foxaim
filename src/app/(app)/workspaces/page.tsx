import type { Metadata } from "next";
import { formatDistanceToNowStrict } from "date-fns";
import { requirePageContext, getWorkspaces } from "@/lib/auth/context";
import { hasRole, type WorkspaceRole } from "@/lib/db/types";
import { PageBody, PageHeader, Section } from "@/components/shell/page";
import { PersonAvatar } from "@/components/person-avatar";
import { InviteDialog, MemberRoleSelect, RevokeInviteButton, WorkspaceList, RenameWorkspace } from "./client";

export const metadata: Metadata = { title: "Workspaces & team" };

export default async function WorkspacesPage() {
  const { supabase, workspace, user } = await requirePageContext();
  const workspaces = await getWorkspaces();
  const isAdmin = hasRole(workspace.role, "admin");
  const [{ data: members }, { data: invites }] = await Promise.all([
    supabase.from("workspace_members").select("user_id, role, created_at").eq("workspace_id", workspace.id).order("created_at"),
    isAdmin ? supabase.from("invitations").select("id, email, workspace_role, company_role, created_at, expires_at").eq("workspace_id", workspace.id).is("accepted_at", null).is("revoked_at", null).gt("expires_at", new Date().toISOString()) : Promise.resolve({ data: [] }),
  ]);
  const ids = (members ?? []).map((m) => m.user_id as string);
  const { data: profiles } = ids.length ? await supabase.from("profiles").select("id, email, full_name").in("id", ids) : { data: [] };
  const profile = new Map((profiles ?? []).map((p) => [p.id as string, p]));

  return (
    <PageBody className="max-w-6xl">
      <PageHeader title="Workspaces & team" description="Companies contain workspaces. Each workspace has its own accounts, campaigns, prospects and inbox." />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-6">
          <Section title={<span className="flex items-center gap-2">{workspace.name}</span>} description={`${workspace.company_name} · your role: ${workspace.role}`} actions={isAdmin && <RenameWorkspace id={workspace.id} name={workspace.name} />}>
            <div className="flex items-center justify-between border-b px-5 py-3">
              <p className="text-sm font-medium">Members</p>
              {isAdmin && <InviteDialog myRole={workspace.role} />}
            </div>
            <ul className="divide-y">
              {(members ?? []).map((m) => {
                const p = profile.get(m.user_id as string);
                return (
                  <li key={m.user_id as string} className="flex items-center gap-3 px-5 py-3">
                    <PersonAvatar name={(p?.full_name as string) ?? (p?.email as string)} className="size-8" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{(p?.full_name as string) ?? (p?.email as string) ?? "Member"}{m.user_id === user.id ? " (you)" : ""}</p>
                      <p className="truncate text-xs text-muted-foreground">{p?.email as string}</p>
                    </div>
                    <MemberRoleSelect userId={m.user_id as string} role={m.role as WorkspaceRole} editable={isAdmin && m.user_id !== user.id && hasRole(workspace.role, m.role as WorkspaceRole)} myRole={workspace.role} />
                  </li>
                );
              })}
            </ul>
            {(invites ?? []).length > 0 && (
              <>
                <p className="border-t px-5 pt-3 pb-1 text-xs font-medium text-muted-foreground">Pending invitations</p>
                <ul className="divide-y">
                  {(invites ?? []).map((i) => (
                    <li key={i.id as string} className="flex items-center gap-3 px-5 py-2.5 text-sm">
                      <span className="flex-1 truncate">{i.email as string}</span>
                      <span className="text-xs text-muted-foreground capitalize">{i.workspace_role as string}</span>
                      <span className="text-xs text-muted-foreground">expires {formatDistanceToNowStrict(new Date(i.expires_at as string), { addSuffix: true })}</span>
                      <RevokeInviteButton id={i.id as string} />
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Section>
          <div className="rounded-xl border bg-card p-5 text-sm">
            <p className="mb-2 font-medium">Roles</p>
            <ul className="space-y-1 text-muted-foreground">
              <li><b className="text-foreground">Owner / Admin</b>: everything, including members, settings and removing accounts. Company owners and admins can access all company workspaces.</li>
              <li><b className="text-foreground">Manager</b>: campaigns, LinkedIn account connection, pausing and limits.</li>
              <li><b className="text-foreground">Member</b>: prospects, templates and replying in the Unibox.</li>
              <li><b className="text-foreground">Viewer</b>: read-only.</li>
            </ul>
          </div>
        </div>
        <WorkspaceList current={workspace.id} workspaces={workspaces} />
      </div>
    </PageBody>
  );
}
