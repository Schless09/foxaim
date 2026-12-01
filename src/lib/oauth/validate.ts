/**
 * Pure OAuth request validation (no I/O), shared by the registration endpoint,
 * the consent page and the token endpoint. Unit-tested.
 */
import { API_KEY_SCOPES, type ApiKeyScope } from "@/lib/db/types";

export const DEFAULT_SCOPES: ApiKeyScope[] = ["campaigns:read", "prospects:write"];
/**
 * Scopes advertised in metadata. Clients that don't pass `scope` request all
 * advertised scopes, so reserved ones (prospects:read) are accepted but not listed.
 */
export const ADVERTISED_SCOPES: ApiKeyScope[] = DEFAULT_SCOPES;
export const ACCESS_TOKEN_TTL = 3600; // 1 hour
export const REFRESH_TOKEN_TTL = 60 * 86400; // 60 days, rotated on every use

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"]);

export type RedirectCheck = { ok: true } | { ok: false; error: string };

/**
 * Registration-time rules for redirect URIs:
 * - https anywhere
 * - http only on loopback (native apps, RFC 8252 §7.3)
 * - private-use schemes like cursor:// (RFC 8252 §7.1), never dangerous ones
 * - no fragments
 */
export function checkRedirectUri(raw: string): RedirectCheck {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2000) return { ok: false, error: "redirect_uri is missing or too long" };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid redirect_uri: ${raw.slice(0, 100)}` };
  }
  if (u.hash) return { ok: false, error: "redirect_uri must not contain a fragment" };
  if (BLOCKED_SCHEMES.has(u.protocol)) return { ok: false, error: `redirect_uri scheme ${u.protocol} is not allowed` };
  if (u.protocol === "https:") return u.hostname ? { ok: true } : { ok: false, error: "redirect_uri needs a host" };
  if (u.protocol === "http:") {
    return LOOPBACK_HOSTS.has(u.hostname) ? { ok: true } : { ok: false, error: "http redirect_uris are only allowed for localhost / 127.0.0.1" };
  }
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) ? { ok: true } : { ok: false, error: "Invalid redirect_uri scheme" };
}

/** Exact match, or a loopback URI that differs only by port (mirrors oauth_redirect_allowed in SQL). */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || !LOOPBACK_HOSTS.has(u.hostname)) return false;
  const strip = (x: URL) => `${x.protocol}//${x.hostname}${x.pathname}${x.search}`;
  return registered.some((r) => {
    try {
      const ru = new URL(r);
      return ru.protocol === "http:" && LOOPBACK_HOSTS.has(ru.hostname) && strip(ru) === strip(u);
    } catch {
      return false;
    }
  });
}

/** Parses a space-separated scope string. Empty means the defaults. */
export function parseScopes(scope: string | null | undefined): { ok: true; scopes: ApiKeyScope[] } | { ok: false; error: string } {
  const parts = (scope ?? "").split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { ok: true, scopes: [...DEFAULT_SCOPES] };
  const unknown = parts.filter((p) => !(API_KEY_SCOPES as readonly string[]).includes(p));
  if (unknown.length) return { ok: false, error: `Unknown scope: ${unknown.join(" ")}` };
  return { ok: true, scopes: [...new Set(parts)].sort() as ApiKeyScope[] };
}

const trimSlash = (s: string) => s.replace(/\/+$/, "");

/** RFC 8707: the resource, if given, must be this server's MCP endpoint (or its origin). */
export function checkResource(resource: string | null | undefined, appBaseUrl: string): { ok: true; resource: string | null } | { ok: false; error: string } {
  if (!resource) return { ok: true, resource: null };
  const base = trimSlash(appBaseUrl);
  const r = trimSlash(resource);
  if (r === `${base}/mcp` || r === base) return { ok: true, resource: r };
  return { ok: false, error: "This authorization server only issues tokens for its own MCP endpoint" };
}

export type AuthorizeParams = {
  responseType: string | null;
  clientId: string | null;
  redirectUri: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  scope: string | null;
  state: string | null;
  resource: string | null;
};

export function readAuthorizeParams(sp: URLSearchParams | Record<string, string | string[] | undefined>): AuthorizeParams {
  const get = (k: string) => {
    if (sp instanceof URLSearchParams) return sp.get(k);
    const v = sp[k];
    return typeof v === "string" ? v : Array.isArray(v) ? (v[0] ?? null) : null;
  };
  return {
    responseType: get("response_type"),
    clientId: get("client_id"),
    redirectUri: get("redirect_uri"),
    codeChallenge: get("code_challenge"),
    codeChallengeMethod: get("code_challenge_method"),
    scope: get("scope"),
    state: get("state"),
    resource: get("resource"),
  };
}

/**
 * Errors that may be sent back to the client's redirect_uri (only once the
 * client and redirect_uri themselves have been validated).
 */
export function checkAuthorizeRequest(p: AuthorizeParams, appBaseUrl: string):
  | { ok: true; scopes: ApiKeyScope[]; resource: string | null }
  | { ok: false; error: "unsupported_response_type" | "invalid_request" | "invalid_scope" | "invalid_target"; description: string } {
  if (p.responseType !== "code") return { ok: false, error: "unsupported_response_type", description: "Only response_type=code is supported" };
  if (!p.codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(p.codeChallenge)) return { ok: false, error: "invalid_request", description: "PKCE code_challenge is required" };
  if (p.codeChallengeMethod !== "S256") return { ok: false, error: "invalid_request", description: "code_challenge_method must be S256" };
  if (p.state && p.state.length > 1000) return { ok: false, error: "invalid_request", description: "state is too long" };
  const scopes = parseScopes(p.scope);
  if (!scopes.ok) return { ok: false, error: "invalid_scope", description: scopes.error };
  const resource = checkResource(p.resource, appBaseUrl);
  if (!resource.ok) return { ok: false, error: "invalid_target", description: resource.error };
  return { ok: true, scopes: scopes.scopes, resource: resource.resource };
}

/** Builds the redirect back to the client with code or error, state and iss (RFC 9207). */
export function buildClientRedirect(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

export function authorizationServerMetadata(base: string) {
  const b = trimSlash(base);
  return {
    issuer: b,
    authorization_endpoint: `${b}/oauth/authorize`,
    token_endpoint: `${b}/api/oauth/token`,
    registration_endpoint: `${b}/api/oauth/register`,
    revocation_endpoint: `${b}/api/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [...ADVERTISED_SCOPES],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${b}/settings/api-keys`,
  };
}

export function protectedResourceMetadata(base: string) {
  const b = trimSlash(base);
  return {
    resource: `${b}/mcp`,
    authorization_servers: [b],
    scopes_supported: [...ADVERTISED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "FoxAim",
    resource_documentation: `${b}/settings/api-keys`,
  };
}

export function protectedResourceMetadataUrl(base: string) {
  return `${trimSlash(base)}/.well-known/oauth-protected-resource/mcp`;
}
