import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { checkRedirectUri } from "./validate";

/**
 * CORS for OAuth metadata/endpoints and /mcp. Safe with "*": none of these use
 * cookies; they authenticate with bearer tokens or client credentials only.
 */
export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID, X-FoxAim-Client",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version, X-Request-Id",
  "Access-Control-Max-Age": "86400",
};

export const preflight = () => new Response(null, { status: 204, headers: CORS_HEADERS });

export function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v);
  return res;
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return withCors(Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...extra } }));
}

/** RFC 6749 §5.2 style error. */
export function oauthError(error: string, description: string, status = 400, extra: Record<string, string> = {}) {
  return json({ error, error_description: description }, status, extra);
}

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = (prefix: string, bytes = 32) => prefix + randomBytes(bytes).toString("base64url");

export function requestIp(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
}

/** Postgres-backed fixed-window limit; fails open like the rest of the app. */
export async function rateLimited(key: string, limit: number, windowSeconds: number) {
  const { data, error } = await createAdminClient().rpc("check_rate_limit", { p_key: key, p_limit: limit, p_window_seconds: windowSeconds });
  return !error && data === false;
}

/** Reads form-encoded (standard) or JSON (lenient) bodies into a flat string map. */
export async function readBody(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const o = (await request.json()) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => typeof v === "string") as [string, string][]);
    }
    const text = await request.text();
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Dynamic Client Registration (RFC 7591)
// ---------------------------------------------------------------------------

export const registrationSchema = z.object({
  redirect_uris: z.array(z.string()).min(1, "redirect_uris is required").max(10),
  client_name: z.string().trim().max(100).optional(),
  client_uri: z.string().url().max(500).optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().optional(),
});

export type RegistrationResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

export async function registerClient(input: unknown): Promise<RegistrationResult> {
  const parsed = registrationSchema.safeParse(input);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    const isRedirect = i?.path[0] === "redirect_uris";
    return { ok: false, error: isRedirect ? "invalid_redirect_uri" : "invalid_client_metadata", description: `${i?.path.join(".") || "body"}: ${i?.message}` };
  }
  const m = parsed.data;
  for (const uri of m.redirect_uris) {
    const c = checkRedirectUri(uri);
    if (!c.ok) return { ok: false, error: "invalid_redirect_uri", description: c.error };
  }
  if (m.grant_types?.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    return { ok: false, error: "invalid_client_metadata", description: "Only authorization_code and refresh_token grants are supported" };
  }
  if (m.response_types?.some((r) => r !== "code")) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the code response type is supported" };
  }

  // RFC 7591 default is client_secret_basic; MCP clients usually ask for "none".
  const method = m.token_endpoint_auth_method ?? "client_secret_basic";
  const clientId = randomToken("fxc_", 16);
  const secret = method === "none" ? null : randomToken("fxcs_");
  const name = m.client_name?.trim() || hostOf(m.redirect_uris[0]) || "MCP client";

  const { error } = await createAdminClient().from("oauth_clients").insert({
    client_id: clientId,
    client_secret_hash: secret ? sha256Hex(secret) : null,
    client_name: name.slice(0, 100),
    client_uri: m.client_uri ?? null,
    redirect_uris: [...new Set(m.redirect_uris)],
    token_endpoint_auth_method: method,
  });
  if (error) {
    logger.error("oauth.register_failed", { error: error.message });
    throw new Error("registration failed");
  }
  return {
    ok: true,
    body: {
      client_id: clientId,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: [...new Set(m.redirect_uris)],
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  };
}

function hostOf(uri: string) {
  try {
    return new URL(uri).hostname || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Client authentication at the token / revocation endpoints
// ---------------------------------------------------------------------------

export type OAuthClientRow = {
  client_id: string;
  client_name: string;
  client_secret_hash: string | null;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
};

export async function getClient(clientId: string | null | undefined): Promise<OAuthClientRow | null> {
  if (!clientId || clientId.length > 100) return null;
  const { data } = await createAdminClient()
    .from("oauth_clients")
    .select("client_id, client_name, client_secret_hash, redirect_uris, token_endpoint_auth_method")
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as OAuthClientRow | null) ?? null;
}

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Identifies and authenticates the client from HTTP Basic or the body.
 * Confidential clients may use either method; public clients just send client_id.
 */
export async function authenticateClient(request: Request, body: Record<string, string>): Promise<OAuthClientRow | null> {
  let id = body.client_id ?? null;
  let secret = body.client_secret ?? null;
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("basic ")) {
    try {
      const [u, p] = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8").split(":");
      id = decodeURIComponent(u ?? "");
      secret = decodeURIComponent(p ?? "");
    } catch {
      return null;
    }
  }
  const client = await getClient(id);
  if (!client) return null;
  if (client.token_endpoint_auth_method === "none") return client;
  if (!secret || !client.client_secret_hash) return null;
  return safeEqualHex(sha256Hex(secret), client.client_secret_hash) ? client : null;
}
