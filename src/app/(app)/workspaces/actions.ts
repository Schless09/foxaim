"use server";
import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { appUrl } from "@/lib/env";
import { sha256 } from "@/lib/sync/accounts";
import { audit } from "@/lib/audit";
import { postWorkspaceJoinAlert } from "@/lib/slack-join";
import { enforceRateLimit } from "@/lib/rate-limit";
import { ROLE_RANK, type WorkspaceRole } from "@/lib/db/types";

const wsRole = z.enum(["viewer", "member", "manager", "admin", "owner"]);

export const inviteMember = action(
  z.object({ email: z.string().email().max(200), workspaceRole: wsRole, companyRole: z.enum(["member", "admin", "owner"]) }),
  async ({ email, workspaceRole, companyRole }) => {
    const { supabase, workspace, user } = await requireWorkspace("admin");
    await enforceRateLimit(`invite:${user.id}`, 30, 3600);
    if (ROLE_RANK[workspaceRole] > ROLE_RANK[workspace.role]) throw new UserFacingError("You can't invite someone with a higher role than yours");
    const { data: myCompanyRole } = await supabase.rpc("company_role_of", { p_company_id: workspace.company_id });
    if (companyRole !== "member" && !(myCompanyRole === "owner" || (myCompanyRole === "admin" && companyRole === "admin"))) {
      throw new UserFacingError("Only company owners can grant company owner; admins can grant company admin");
    }
    const token = randomBytes(24).toString("base64url");
    const admin = createAdminClient();
    const { error } = await admin.from("invitations").insert({
      company_id: workspace.company_id, workspace_id: workspace.id, email: email.toLowerCase(), company_role: companyRole,
      workspace_role: workspaceRole, token_hash: sha256(token), invited_by: user.id,
    });
    if (error) throw new UserFacingError("Could not create the invitation");
    const link = appUrl(`/invite/${token}`);
    // Best effort: Supabase sends an invite email to addresses without an account.
    let emailed = false;
    try {
      const r = await admin.auth.admin.inviteUserByEmail(email, { redirectTo: appUrl(`/auth/callback?next=${encodeURIComponent(`/invite/${token}`)}`) });
      emailed = !r.error;
    } catch {
      /* existing user or email disabled: share the link instead */
    }
    await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "member.invited", entityType: "invitation", metadata: { email, workspaceRole, companyRole } });
    revalidatePath("/workspaces");
    return { link, emailed };
  },
);

export const revokeInvitation = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, workspace, user } = await requireWorkspace("admin");
  check(await supabase.from("invitations").update({ revoked_at: new Date().toISOString() }).eq("id", id).eq("company_id", workspace.company_id));
  await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "invitation.revoked", entityType: "invitation", entityId: id });
  revalidatePath("/workspaces");
  return { ok: true };
});

export const updateMemberRole = action(z.object({ userId: z.string().uuid(), role: wsRole }), async ({ userId, role }) => {
  const { supabase, workspace, user } = await requireWorkspace("admin");
  if (userId === user.id) throw new UserFacingError("You can't change your own role");
  if (ROLE_RANK[role as WorkspaceRole] > ROLE_RANK[workspace.role]) throw new UserFacingError("You can't grant a role higher than yours");
  const data = check(await supabase.from("workspace_members").update({ role }).eq("workspace_id", workspace.id).eq("user_id", userId).select("id")) as { id: string }[];
  if (!data.length) throw new UserFacingError("Member not found or outranks you");
  await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "member.role_changed", entityType: "user", entityId: userId, metadata: { role } });
  revalidatePath("/workspaces");
  return { ok: true };
});

export const removeMember = action(z.object({ userId: z.string().uuid() }), async ({ userId }) => {
  const { supabase, workspace, user } = await requireWorkspace("viewer");
  if (userId !== user.id && !(["admin", "owner"] as WorkspaceRole[]).includes(workspace.role)) throw new UserFacingError("Only admins can remove members");
  const data = check(await supabase.from("workspace_members").delete().eq("workspace_id", workspace.id).eq("user_id", userId).select("id")) as { id: string }[];
  if (!data.length) throw new UserFacingError("Member not found or outranks you");
  await audit({ workspaceId: workspace.id, companyId: workspace.company_id, actorId: user.id, action: "member.removed", entityType: "user", entityId: userId });
  revalidatePath("/workspaces");
  return { ok: true };
});

export const acceptInvitation = action(z.object({ token: z.string().min(10).max(200) }), async ({ token }) => {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("accept_invitation", { p_token: token });
  if (error) throw new UserFacingError(error.message.includes("different email") ? "This invitation was sent to a different email address. Sign in with that address." : "This invitation is invalid or has expired.");
  const joined = data as { company_id: string; workspace_id: string | null };
  if (joined.workspace_id) {
    const { data: auth } = await supabase.auth.getUser();
    const meta = auth.user?.user_metadata as { full_name?: string; name?: string } | undefined;
    const who = meta?.full_name || meta?.name || auth.user?.email || "Someone";
    await postWorkspaceJoinAlert(joined.workspace_id, `*${who}* accepted their invitation and joined the workspace`, "/workspaces");
  }
  return joined;
});
