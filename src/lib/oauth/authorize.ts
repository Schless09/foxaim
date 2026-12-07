import "server-only";
import type { ApiKeyScope } from "@/lib/db/types";
import { env } from "@/lib/env";
import { getClient, type OAuthClientRow } from "./server";
import { buildClientRedirect, checkAuthorizeRequest, redirectMatches, type AuthorizeParams } from "./validate";

export type ResolvedAuthorize =
  /** Can't trust the redirect_uri: show an error page, never redirect. */
  | { kind: "fatal"; message: string }
  /** Valid client + redirect but a bad request: send the error back to the client. */
  | { kind: "redirect"; url: string }
  | { kind: "ok"; client: OAuthClientRow; scopes: ApiKeyScope[]; resource: string | null; params: AuthorizeParams };

export const issuer = () => env().FOXAIM_APP_URL.replace(/\/+$/, "");

/** Validates an authorization request. Used by the consent page and again by the approve action. */
export async function resolveAuthorize(params: AuthorizeParams): Promise<ResolvedAuthorize> {
  const client = await getClient(params.clientId);
  if (!client) return { kind: "fatal", message: "This app isn't registered with Recruitcha GTM. Try connecting again from the app." };
  if (!params.redirectUri || !redirectMatches(client.redirect_uris, params.redirectUri)) {
    return { kind: "fatal", message: "The redirect address doesn't match what this app registered, so Recruitcha GTM stopped for your safety." };
  }
  const check = checkAuthorizeRequest(params, env().FOXAIM_APP_URL);
  if (!check.ok) {
    return {
      kind: "redirect",
      url: buildClientRedirect(params.redirectUri, { error: check.error, error_description: check.description, state: params.state, iss: issuer() }),
    };
  }
  return { kind: "ok", client, scopes: check.scopes, resource: check.resource, params };
}

export function redirectHost(uri: string) {
  try {
    const u = new URL(uri);
    return u.host || `${u.protocol}//`;
  } catch {
    return uri;
  }
}
