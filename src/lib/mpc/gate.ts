import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/** MpcBrain is switched on per workspace (workspace_settings.mpc_enabled). */
export async function mpcEnabled(workspaceId: string): Promise<boolean> {
  const { data } = await createAdminClient().from("workspace_settings").select("mpc_enabled").eq("workspace_id", workspaceId).maybeSingle();
  return Boolean(data?.mpc_enabled);
}
