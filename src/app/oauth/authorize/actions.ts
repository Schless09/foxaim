"use server";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { issuer, resolveAuthorize } from "@/lib/oauth/authorize";
import { buildClientRedirect, type AuthorizeParams } from "@/lib/oauth/validate";
import { logger } from "@/lib/logger";

const paramsSchema = z.object({
  responseType: z.string().nullable(),
  clientId: z.string().nullable(),
  redirectUri: z.string().nullable(),
  codeChallenge: z.string().nullable(),
  codeChallengeMethod: z.string().nullable(),
  scope: z.string().nullable(),
  state: z.string().nullable(),
  resource: z.string().nullable(),
});

/**
 * Approve or deny. Everything is re-validated here: nothing from the consent
 * page is trusted. Returns the URL to send the browser to.
 */
export const decideAuthorization = action(
  z.object({ params: paramsSchema, workspaceId: z.string().uuid().optional(), approve: z.boolean() }),
  async ({ params, workspaceId, approve }) => {
    const resolved = await resolveAuthorize(params as AuthorizeParams);
    if (resolved.kind === "fatal") throw new UserFacingError(resolved.message);
    if (resolved.kind === "redirect") return { redirectTo: resolved.url };
    const redirectUri = params.redirectUri!;

    if (!approve) {
      return { redirectTo: buildClientRedirect(redirectUri, { error: "access_denied", error_description: "The user declined access", state: params.state, iss: issuer() }) };
    }
    if (!workspaceId) throw new UserFacingError("Choose a workspace");
    const { supabase } = await requireWorkspace("manager", workspaceId);
    const { data: code, error } = await supabase.rpc("oauth_create_auth_code", {
      p_client_id: resolved.client.client_id,
      p_workspace_id: workspaceId,
      p_redirect_uri: redirectUri,
      p_code_challenge: params.codeChallenge,
      p_scopes: resolved.scopes,
      p_resource: resolved.resource,
    });
    if (error || !code) {
      logger.warn("oauth.authorize_failed", { code: error?.code, message: error?.message });
      throw new UserFacingError("Could not authorize this app. Please try again.");
    }
    return { redirectTo: buildClientRedirect(redirectUri, { code: code as string, state: params.state, iss: issuer() }) };
  },
);
