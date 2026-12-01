"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { ForbiddenError, requireWorkspace } from "@/lib/auth/context";
import { API_KEY_SCOPES } from "@/lib/db/types";
import { logger } from "@/lib/logger";

const PATH = "/settings/api-keys";

/** Maps errors raised by the api key RPCs to messages users can act on. */
function rpcError(error: { code?: string; message: string }): never {
  if (error.code === "42501" || error.code === "P0002") throw new ForbiddenError();
  if (error.code === "54000") throw new UserFacingError("This workspace already has 25 active API keys. Revoke one first.");
  if (error.code === "22023") throw new UserFacingError("The expiry date must be in the future.");
  if (error.code === "23514") throw new UserFacingError("Choose at least one valid permission.");
  logger.warn("api_keys.rpc_failed", { code: error.code, message: error.message });
  throw new UserFacingError("Could not save the API key. Please try again.");
}

export const createApiKey = action(
  z.object({
    name: z.string().trim().min(1, "Give the key a name").max(80),
    scopes: z.array(z.enum(API_KEY_SCOPES)).min(1, "Choose at least one permission"),
    expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365)]).nullable(),
  }),
  async ({ name, scopes, expiresInDays }) => {
    const { supabase, workspace } = await requireWorkspace("manager");
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000).toISOString() : null;
    const { data, error } = await supabase.rpc("create_api_key", {
      p_workspace_id: workspace.id,
      p_name: name,
      p_scopes: scopes,
      p_expires_at: expiresAt,
    });
    if (error) rpcError(error);
    revalidatePath(PATH);
    return data as { id: string; prefix: string; secret: string };
  },
);

export const revokeApiKey = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase } = await requireWorkspace("manager");
  const { error } = await supabase.rpc("revoke_api_key", { p_key_id: id });
  if (error) rpcError(error);
  revalidatePath(PATH);
  return { ok: true };
});

export const revokeConnectedApp = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase } = await requireWorkspace("manager");
  const { error } = await supabase.rpc("revoke_oauth_grant", { p_grant_id: id });
  if (error) rpcError(error);
  revalidatePath(PATH);
  return { ok: true };
});
