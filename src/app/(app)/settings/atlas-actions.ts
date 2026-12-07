"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/audit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { encryptSecret, secretHint } from "@/lib/secrets";
import { AtlasClient, AtlasError } from "@/lib/atlas/client";
import { ATLAS_KEY_PURPOSE } from "@/lib/atlas/sync";

const listId = z.string().trim().max(100).transform((v) => v || null).nullable();

/** Checks the key against Atlas, then stores it encrypted. Admins only. */
export const connectAtlas = action(
  z.object({
    apiKey: z.string().trim().min(10, "Paste your Atlas API key").max(500),
    atlasUserEmail: z.string().trim().toLowerCase().email("Enter the email you sign in to Atlas with"),
    candidateListId: listId.optional(),
    contactListId: listId.optional(),
  }),
  async ({ apiKey, atlasUserEmail, candidateListId, contactListId }) => {
    const { workspace, user } = await requireWorkspace("admin");
    await enforceRateLimit(`atlas-connect:${user.id}`, 10, 300);
    try {
      await new AtlasClient(apiKey).ping();
    } catch (e) {
      if (e instanceof AtlasError && (e.status === 401 || e.status === 403)) throw new UserFacingError("Atlas rejected this API key");
      throw new UserFacingError(`Couldn't reach Atlas: ${(e as Error).message}`);
    }
    const { error } = await createAdminClient().from("atlas_connections").upsert({
      workspace_id: workspace.id,
      api_key_encrypted: encryptSecret(apiKey, ATLAS_KEY_PURPOSE),
      key_hint: secretHint(apiKey),
      atlas_user_email: atlasUserEmail,
      enabled: true,
      candidate_list_id: candidateListId ?? null,
      contact_list_id: contactListId ?? null,
      connected_by: user.id,
      last_error: null,
      last_error_at: null,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(error.message);
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "atlas.connected", metadata: { key_hint: secretHint(apiKey) } });
    revalidatePath("/settings");
    return { ok: true };
  },
);

export const updateAtlasSettings = action(
  z.object({ enabled: z.boolean(), atlasUserEmail: z.string().trim().toLowerCase().email("Enter the email you sign in to Atlas with"), candidateListId: listId, contactListId: listId }),
  async ({ enabled, atlasUserEmail, candidateListId, contactListId }) => {
    const { workspace, user } = await requireWorkspace("admin");
    const { data, error } = await createAdminClient()
      .from("atlas_connections")
      .update({ enabled, atlas_user_email: atlasUserEmail, candidate_list_id: candidateListId, contact_list_id: contactListId, updated_at: new Date().toISOString() })
      .eq("workspace_id", workspace.id)
      .select("workspace_id");
    if (error) throw new Error(error.message);
    if (!data?.length) throw new UserFacingError("Atlas isn't connected");
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "atlas.settings_updated", metadata: { enabled, candidateListId, contactListId } });
    revalidatePath("/settings");
    return { ok: true };
  },
);

export const disconnectAtlas = action(z.object({}), async () => {
  const { workspace, user } = await requireWorkspace("admin");
  const { error } = await createAdminClient().from("atlas_connections").delete().eq("workspace_id", workspace.id);
  if (error) throw new Error(error.message);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "atlas.disconnected" });
  revalidatePath("/settings");
  return { ok: true };
});

/** Puts failed syncs back in the queue (e.g. after fixing the key). */
export const retryAtlasFailures = action(z.object({}), async () => {
  const { workspace, user } = await requireWorkspace("manager");
  const { data, error } = await createAdminClient()
    .from("atlas_sync_items")
    .update({ status: "pending", attempts: 0, next_attempt_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("workspace_id", workspace.id)
    .eq("status", "failed")
    .select("id");
  if (error) throw new Error(error.message);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "atlas.retried", metadata: { count: data?.length ?? 0 } });
  revalidatePath("/settings");
  return { retried: data?.length ?? 0 };
});
