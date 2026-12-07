"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit, notifyWorkspace } from "@/lib/audit";
import { isValidTimeZone } from "@/lib/engine/window";
import { hasRole } from "@/lib/db/types";

export const updateWorkspaceSettings = action(
  z.object({ test_mode: z.boolean(), default_timezone: z.string().refine(isValidTimeZone, "Unknown timezone"), webhook_retention_days: z.number().int().min(1).max(90), default_contact_scope: z.enum(["all", "campaign_and_list"]), contact_cooldown_days: z.number().int().min(0, "Use 0 to turn the cooldown off").max(45, "The cooldown can be at most 45 days") }),
  async (input) => {
    const { supabase, workspace, user } = await requireWorkspace("admin");
    check(await supabase.from("workspace_settings").update(input).eq("workspace_id", workspace.id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "workspace.settings_updated", metadata: input });
    revalidatePath("/", "layout");
    return { ok: true };
  },
);

/** Emergency stop: managers can engage it, only admins can release it. */
export const setEmergencyStop = action(z.object({ on: z.boolean() }), async ({ on }) => {
  const { workspace, user } = await requireWorkspace(on ? "manager" : "admin");
  if (!on && !hasRole(workspace.role, "admin")) throw new UserFacingError("Only admins can release the emergency stop");
  const admin = createAdminClient();
  await admin
    .from("workspace_settings")
    .update(on ? { emergency_stop: true, emergency_stop_at: new Date().toISOString(), emergency_stop_by: user.id } : { emergency_stop: false, emergency_stop_at: null, emergency_stop_by: null })
    .eq("workspace_id", workspace.id);
  if (on) {
    // Stop everything queued right now (the claim gate also blocks anything in flight).
    const { data: accounts } = await admin.from("linkedin_accounts").select("id").eq("workspace_id", workspace.id);
    for (const a of accounts ?? []) await admin.rpc("engine_cancel_account_jobs", { p_account_id: a.id, p_reason: "emergency_stop" });
    await notifyWorkspace(workspace.id, { kind: "campaign_error", title: "Emergency stop engaged", body: "All LinkedIn actions in this workspace are blocked.", link: "/settings" });
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: on ? "emergency_stop.engaged" : "emergency_stop.released" });
  revalidatePath("/", "layout");
  return { ok: true };
});

export const updateProfile = action(z.object({ full_name: z.string().trim().min(1).max(100) }), async ({ full_name }) => {
  const { supabase, user } = await requireWorkspace("viewer");
  check(await supabase.from("profiles").update({ full_name }).eq("id", user.id));
  revalidatePath("/", "layout");
  return { ok: true };
});

/** The workspace's AI knowledge: what every AI draft may draw on. Managers edit it (it changes what's sent). */
export const updateAiKnowledge = action(z.object({ ai_knowledge: z.string().max(20000, "Keep it under 20,000 characters") }), async ({ ai_knowledge }) => {
  const { workspace, user } = await requireWorkspace("manager");
  await createAdminClient()
    .from("workspace_settings")
    .update({ ai_knowledge: ai_knowledge.trim(), ai_knowledge_updated_at: new Date().toISOString(), ai_knowledge_updated_by: user.id })
    .eq("workspace_id", workspace.id);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "workspace.ai_knowledge_updated", metadata: { length: ai_knowledge.trim().length } });
  revalidatePath("/settings");
  return { ok: true };
});
