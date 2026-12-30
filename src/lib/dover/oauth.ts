import "server-only";
/**
 * Connecting a workspace to Dover over OAuth (authorization code + PKCE, a
 * public client registered dynamically), so foxaim can use Dover's MCP server:
 * find and add candidates and write notes, which Dover's public REST API
 * can't. Tokens are stored encrypted and refreshed before they expire.
 */
import { createHash, randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { appUrl } from "@/lib/env";

const DOVER = "https://app.dover.com";
export const DOVER_MCP_URL = `${DOVER}/mcp`;
/** The interviews scopes are for scorecards. Our client id is registered with these, so when they change, clear its row in oauth_client_registrations. */
const SCOPES = "candidates:read candidates:write jobs:read interviews:read interviews:write";
const TOKEN_PURPOSE = "dover.oauth.token";
const VERIFIER_PURPOSE = "dover.oauth.verifier";

export const doverRedirectUri = () => appUrl("/api/integrations/dover/callback");

async function post(path: string, body: Record<string, unknown> | URLSearchParams): Promise<Record<string, unknown>> {
  const form = body instanceof URLSearchParams;
  const res = await fetch(`${DOVER}${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form ? body.toString() : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Dover ${path} failed (${res.status}): ${String(json.error_description ?? json.error ?? JSON.stringify(json)).slice(0, 300)}`);
  return json;
}

/** Our client id at Dover for this redirect URI (registered once). */
async function clientId(redirectUri: string): Promise<string> {
  const admin = createAdminClient();
  const { data } = await admin.from("oauth_client_registrations").select("client_id").eq("provider", "dover").eq("redirect_uri", redirectUri).maybeSingle();
  if (data?.client_id) return data.client_id as string;
  const r = await post("/oauth/register", {
    client_name: "Recruitcha GTM",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPES,
  });
  const id = String(r.client_id ?? "");
  if (!id) throw new Error("Dover didn't return a client id");
  await admin.from("oauth_client_registrations").upsert({ provider: "dover", redirect_uri: redirectUri, client_id: id }, { onConflict: "provider,redirect_uri" });
  return id;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Starts a connection: stores state + PKCE verifier and returns Dover's consent URL. */
export async function doverAuthorizeUrl(workspaceId: string, userId: string): Promise<string> {
  const redirectUri = doverRedirectUri();
  const id = await clientId(redirectUri);
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(32));
  const admin = createAdminClient();
  await admin.from("dover_oauth_states").delete().lt("created_at", new Date(Date.now() - 3600_000).toISOString());
  await admin.from("dover_oauth_states").insert({ state, workspace_id: workspaceId, user_id: userId, verifier_encrypted: encryptSecret(verifier, VERIFIER_PURPOSE), redirect_uri: redirectUri });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource: DOVER_MCP_URL,
  });
  return `${DOVER}/oauth/authorize?${q}`;
}

type TokenSet = { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };

async function saveTokens(workspaceId: string, cid: string, t: TokenSet, connectedBy?: string) {
  const row: Record<string, unknown> = {
    workspace_id: workspaceId,
    client_id: cid,
    access_token_encrypted: encryptSecret(t.access_token, TOKEN_PURPOSE),
    expires_at: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null,
    scope: t.scope ?? null,
    last_error: null,
    last_error_at: null,
  };
  if (t.refresh_token) row.refresh_token_encrypted = encryptSecret(t.refresh_token, TOKEN_PURPOSE);
  if (connectedBy) row.connected_by = connectedBy;
  await createAdminClient().from("dover_connections").upsert(row, { onConflict: "workspace_id" });
}

/** Finishes a connection from the callback. Returns the workspace it was for. */
export async function completeDoverAuthorization(state: string, code: string, userId: string): Promise<string> {
  const admin = createAdminClient();
  const { data: s } = await admin.from("dover_oauth_states").select("*").eq("state", state).maybeSingle();
  if (!s) throw new Error("This Dover sign-in link expired. Start again from Settings.");
  await admin.from("dover_oauth_states").delete().eq("state", state);
  if (s.user_id !== userId) throw new Error("This Dover sign-in was started by someone else.");
  if (Date.parse(s.created_at as string) < Date.now() - 3600_000) throw new Error("This Dover sign-in link expired. Start again from Settings.");
  const cid = await clientId(s.redirect_uri as string);
  const t = (await post(
    "/oauth/token",
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: s.redirect_uri as string, client_id: cid, code_verifier: decryptSecret(s.verifier_encrypted as string, VERIFIER_PURPOSE), resource: DOVER_MCP_URL }),
  )) as TokenSet;
  if (!t.access_token) throw new Error("Dover didn't return an access token");
  await saveTokens(s.workspace_id as string, cid, t, userId);
  return s.workspace_id as string;
}

/** A valid access token for the workspace, refreshed when close to expiry; null when not connected. */
export async function doverAccessToken(workspaceId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data: c } = await admin.from("dover_connections").select("client_id, access_token_encrypted, refresh_token_encrypted, expires_at").eq("workspace_id", workspaceId).maybeSingle();
  if (!c) return null;
  const fresh = !c.expires_at || Date.parse(c.expires_at as string) > Date.now() + 60_000;
  if (fresh) return decryptSecret(c.access_token_encrypted as string, TOKEN_PURPOSE);
  if (!c.refresh_token_encrypted) throw new Error("The Dover connection expired. Reconnect it in Settings.");
  try {
    const t = (await post(
      "/oauth/token",
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: decryptSecret(c.refresh_token_encrypted as string, TOKEN_PURPOSE), client_id: c.client_id as string, resource: DOVER_MCP_URL }),
    )) as TokenSet;
    await saveTokens(workspaceId, c.client_id as string, t);
    return t.access_token;
  } catch (e) {
    await markDoverError(workspaceId, `Couldn't refresh the Dover connection: ${(e as Error).message}`);
    throw new Error("The Dover connection expired. Reconnect it in Settings.");
  }
}

export async function markDoverError(workspaceId: string, error: string | null) {
  await createAdminClient()
    .from("dover_connections")
    .update(error ? { last_error: error.slice(0, 500), last_error_at: new Date().toISOString() } : { last_success_at: new Date().toISOString(), last_error: null, last_error_at: null })
    .eq("workspace_id", workspaceId);
}

export async function disconnectDover(workspaceId: string) {
  const admin = createAdminClient();
  const { data: c } = await admin.from("dover_connections").select("client_id, refresh_token_encrypted").eq("workspace_id", workspaceId).maybeSingle();
  if (c?.refresh_token_encrypted) {
    await post("/oauth/revoke", new URLSearchParams({ token: decryptSecret(c.refresh_token_encrypted as string, TOKEN_PURPOSE), client_id: c.client_id as string })).catch(() => undefined);
  }
  await admin.from("dover_connections").delete().eq("workspace_id", workspaceId);
}
