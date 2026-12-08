import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { hasRole, type CompanyRole, type WorkspaceRole } from "@/lib/db/types";

export const ACTIVE_WORKSPACE_COOKIE = "fa_ws";

export class AuthError extends Error {
  constructor(message = "Not signed in") {
    super(message);
    this.name = "AuthError";
  }
}
export class ForbiddenError extends Error {
  constructor(message = "You don't have permission to do that") {
    super(message);
    this.name = "ForbiddenError";
  }
}

export type WorkspaceSummary = { id: string; name: string; company_id: string; company_name: string; role: WorkspaceRole; logo_version: string | null };

export const getUser = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  return data.user ?? null;
});

/** All workspaces the signed-in user can access, with their effective role. */
export const getWorkspaces = cache(async (): Promise<WorkspaceSummary[]> => {
  const user = await getUser();
  if (!user) return [];
  const supabase = await createClient();
  const { data: workspaces } = await supabase
    .from("workspaces")
    .select("id, name, company_id, updated_at, companies(name)")
    .is("deleted_at", null)
    .order("created_at");
  if (!workspaces?.length) return [];
  const { data: wsMembers } = await supabase.from("workspace_members").select("workspace_id, role").eq("user_id", user.id);
  const { data: coMembers } = await supabase.from("company_members").select("company_id, role").eq("user_id", user.id);
  const wsRole = new Map((wsMembers ?? []).map((m) => [m.workspace_id as string, m.role as WorkspaceRole]));
  const coRole = new Map((coMembers ?? []).map((m) => [m.company_id as string, m.role as CompanyRole]));
  return workspaces
    .map((w) => {
      const explicit = wsRole.get(w.id as string);
      const company = coRole.get(w.company_id as string);
      const implied: WorkspaceRole | undefined = company === "owner" ? "owner" : company === "admin" ? "admin" : undefined;
      const role = [explicit, implied].filter(Boolean).sort((a, b) => (hasRole(a!, b!) ? -1 : 1))[0];
      const companies = w.companies as unknown as { name: string } | null;
      return role
        ? { id: w.id as string, name: w.name as string, company_id: w.company_id as string, company_name: companies?.name ?? "", role, logo_version: (w.updated_at as string | null) ?? null }
        : null;
    })
    .filter((x): x is WorkspaceSummary => x !== null);
});

/**
 * Resolves the active workspace for the current request. The cookie value is a
 * PREFERENCE only: it is validated against the user's actual memberships.
 */
export const getActiveWorkspace = cache(async (): Promise<WorkspaceSummary | null> => {
  const list = await getWorkspaces();
  if (list.length === 0) return null;
  const preferred = (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value;
  return list.find((w) => w.id === preferred) ?? list[0];
});

/** For pages: redirects instead of throwing. */
export async function requirePageContext(min: WorkspaceRole = "viewer") {
  const user = await getUser();
  if (!user) redirect("/login");
  const workspace = await getActiveWorkspace();
  if (!workspace) redirect("/onboarding");
  if (!hasRole(workspace.role, min)) redirect("/dashboard?forbidden=1");
  const supabase = await createClient();
  return { user, workspace, supabase };
}

/**
 * For server actions / route handlers. If `workspaceId` is passed (e.g. from a
 * form), membership is re-verified server-side; never trusted as-is.
 */
export async function requireWorkspace(min: WorkspaceRole, workspaceId?: string) {
  const user = await getUser();
  if (!user) throw new AuthError();
  const list = await getWorkspaces();
  const workspace = workspaceId ? list.find((w) => w.id === workspaceId) : await getActiveWorkspace();
  if (!workspace) throw new ForbiddenError("Workspace not found or access denied");
  if (!hasRole(workspace.role, min)) throw new ForbiddenError(`This action requires the ${min} role or higher`);
  const supabase = await createClient();
  return { user, workspace, supabase };
}
