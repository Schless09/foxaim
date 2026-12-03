"use server";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { ACTIVE_WORKSPACE_COOKIE, AuthError, getUser, getWorkspaces, requireWorkspace } from "@/lib/auth/context";
import { createClient } from "@/lib/supabase/server";
import { audit } from "@/lib/audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { validateLogoDataUrl } from "@/lib/accounts/connect-links";

async function setActiveCookie(id: string) {
  (await cookies()).set(ACTIVE_WORKSPACE_COOKIE, id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 365 });
}

export const createCompany = action(
  z.object({ companyName: z.string().trim().min(1, "Company name is required").max(120), workspaceName: z.string().trim().min(1).max(120) }),
  async ({ companyName, workspaceName }) => {
    const user = await getUser();
    if (!user) throw new AuthError();
    const supabase = await createClient();
    const data = check(await supabase.rpc("create_company", { p_name: companyName, p_workspace_name: workspaceName })) as { workspace_id: string };
    await setActiveCookie(data.workspace_id);
    return data;
  },
);

export const createWorkspace = action(
  z.object({ companyId: z.string().uuid(), name: z.string().trim().min(1, "Name is required").max(120) }),
  async ({ companyId, name }) => {
    const supabase = await createClient();
    const res = await supabase.rpc("create_workspace", { p_company_id: companyId, p_name: name });
    if (res.error?.message?.includes("forbidden")) throw new UserFacingError("Only company owners and admins can create workspaces.");
    const id = check(res) as string;
    await setActiveCookie(id);
    revalidatePath("/", "layout");
    return { id };
  },
);

export const switchWorkspace = action(z.object({ workspaceId: z.string().uuid() }), async ({ workspaceId }) => {
  const list = await getWorkspaces();
  if (!list.some((w) => w.id === workspaceId)) throw new UserFacingError("Workspace not found");
  await setActiveCookie(workspaceId);
  revalidatePath("/", "layout");
  return { ok: true };
});

export const renameWorkspace = action(z.object({ workspaceId: z.string().uuid(), name: z.string().trim().min(1).max(120) }), async ({ workspaceId, name }) => {
  const { supabase, user, workspace } = await requireWorkspace("admin", workspaceId);
  check(await supabase.from("workspaces").update({ name }).eq("id", workspace.id));
  await audit({ workspaceId, companyId: workspace.company_id, actorId: user.id, action: "workspace.renamed", entityType: "workspace", entityId: workspaceId, metadata: { name } });
  revalidatePath("/", "layout");
  return { ok: true };
});

export const setWorkspaceLogo = action(z.object({ dataUrl: z.string().max(400_000) }), async ({ dataUrl }) => {
  const { user, workspace } = await requireWorkspace("admin");
  const v = validateLogoDataUrl(dataUrl);
  if (!v.ok) throw new UserFacingError(v.error);
  check(await createAdminClient().from("workspaces").update({ logo_data_url: v.dataUrl }).eq("id", workspace.id));
  await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "workspace.logo_updated", entityType: "workspace", entityId: workspace.id });
  revalidatePath("/settings");
  return { ok: true };
});

export const removeWorkspaceLogo = action(z.object({}), async () => {
  const { user, workspace } = await requireWorkspace("admin");
  check(await createAdminClient().from("workspaces").update({ logo_data_url: null }).eq("id", workspace.id));
  await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "workspace.logo_removed", entityType: "workspace", entityId: workspace.id });
  revalidatePath("/settings");
  return { ok: true };
});

export const markNotificationsRead = action(z.object({ ids: z.array(z.string().uuid()).max(200).optional() }), async ({ ids }) => {
  const { supabase, user, workspace } = await requireWorkspace("viewer");
  let q = supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("user_id", user.id).eq("workspace_id", workspace.id).is("read_at", null);
  if (ids?.length) q = q.in("id", ids);
  check(await q);
  return { ok: true };
});
