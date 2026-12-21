import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import {
  authorizationServerMetadata,
  buildClientRedirect,
  checkAuthorizeRequest,
  checkRedirectUri,
  checkResource,
  parseScopes,
  protectedResourceMetadata,
  readAuthorizeParams,
  redirectMatches,
} from "@/lib/oauth/validate";

let db: FakeDb;
const rpc = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc, from: db.client.from }) }));
vi.mock("@/lib/auth/context", () => ({ ForbiddenError: class extends Error {}, AuthError: class extends Error {} }));
const { authenticateClient, registerClient, sha256Hex } = await import("@/lib/oauth/server");

const BASE = "https://app.foxaim.com";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

describe("redirect URIs", () => {
  it("allows https, loopback http and private-use schemes", () => {
    for (const u of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/callback", "http://localhost/cb", "cursor://anysphere.cursor-mcp/oauth/callback", "com.example.app:/cb"]) {
      expect(checkRedirectUri(u), u).toEqual({ ok: true });
    }
  });
  it("blocks dangerous ones", () => {
    for (const u of ["http://evil.example/cb", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://claude.ai/cb#frag", "not a url", ""]) {
      expect(checkRedirectUri(u).ok, u).toBe(false);
    }
  });
  it("matches exactly, or loopback with any port", () => {
    const reg = ["https://claude.ai/cb", "http://127.0.0.1/callback"];
    expect(redirectMatches(reg, "https://claude.ai/cb")).toBe(true);
    expect(redirectMatches(reg, "https://claude.ai/cb2")).toBe(false);
    expect(redirectMatches(reg, "https://claude.ai:444/cb")).toBe(false);
    expect(redirectMatches(reg, "http://127.0.0.1:51234/callback")).toBe(true);
    expect(redirectMatches(reg, "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectMatches(reg, "http://localhost:51234/callback")).toBe(false);
  });
});

describe("authorize request checks", () => {
  const good = { responseType: "code", clientId: "c", redirectUri: "https://x/cb", codeChallenge: CHALLENGE, codeChallengeMethod: "S256", scope: null, state: "s", resource: null };
  it("accepts a valid request with default scopes", () => {
    expect(checkAuthorizeRequest(good, BASE)).toEqual({ ok: true, scopes: ["campaigns:read", "campaigns:write", "prospects:read", "prospects:write"], resource: null });
  });
  it("requires code + PKCE S256", () => {
    expect(checkAuthorizeRequest({ ...good, responseType: "token" }, BASE)).toMatchObject({ ok: false, error: "unsupported_response_type" });
    expect(checkAuthorizeRequest({ ...good, codeChallenge: null }, BASE)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(checkAuthorizeRequest({ ...good, codeChallengeMethod: "plain" }, BASE)).toMatchObject({ ok: false, error: "invalid_request" });
  });
  it("validates scope and resource", () => {
    expect(parseScopes("prospects:write campaigns:read prospects:write")).toEqual({ ok: true, scopes: ["campaigns:read", "prospects:write"] });
    expect(checkAuthorizeRequest({ ...good, scope: "admin" }, BASE)).toMatchObject({ ok: false, error: "invalid_scope" });
    expect(checkResource(`${BASE}/mcp/`, BASE)).toEqual({ ok: true, resource: `${BASE}/mcp` });
    expect(checkAuthorizeRequest({ ...good, resource: "https://other.example/mcp" }, BASE)).toMatchObject({ ok: false, error: "invalid_target" });
  });
  it("reads params and builds client redirects", () => {
    const p = readAuthorizeParams(new URLSearchParams("response_type=code&client_id=abc&state=xyz"));
    expect(p).toMatchObject({ responseType: "code", clientId: "abc", state: "xyz", scope: null });
    expect(readAuthorizeParams({ client_id: ["a", "b"] }).clientId).toBe("a");
    expect(buildClientRedirect("https://x/cb?keep=1", { code: "c1", state: "s", iss: BASE, error: null })).toBe(
      "https://x/cb?keep=1&code=c1&state=s&iss=https%3A%2F%2Fapp.foxaim.com",
    );
  });
});

describe("metadata", () => {
  it("advertises the endpoints MCP clients need", () => {
    const as = authorizationServerMetadata(`${BASE}/`);
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/api/oauth/token`,
      registration_endpoint: `${BASE}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });
    expect(protectedResourceMetadata(BASE)).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    expect(as.scopes_supported).toEqual(["campaigns:read", "campaigns:write", "prospects:read", "prospects:write"]);
    expect(protectedResourceMetadata(BASE).scopes_supported).toEqual(["campaigns:read", "campaigns:write", "prospects:read", "prospects:write"]);
  });
});

describe("client registration and authentication", () => {
  beforeEach(() => {
    db = createFakeDb({ oauth_clients: [] });
  });

  it("registers a public client", async () => {
    const r = await registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.client_id).toMatch(/^fxc_/);
    expect(r.body.client_secret).toBeUndefined();
    expect(db.tables.oauth_clients[0]).toMatchObject({ client_name: "Claude", client_secret_hash: null, token_endpoint_auth_method: "none" });
  });

  it("issues a hashed secret to confidential clients (RFC default) and authenticates them", async () => {
    const r = await registerClient({ redirect_uris: ["https://app.example.com/cb"] });
    if (!r.ok) throw new Error("expected ok");
    const secret = r.body.client_secret as string;
    expect(secret).toMatch(/^fxcs_/);
    expect(r.body.client_name).toBe("app.example.com");
    expect(db.tables.oauth_clients[0].client_secret_hash).toBe(sha256Hex(secret));

    const id = r.body.client_id as string;
    const basic = "Basic " + Buffer.from(`${id}:${secret}`).toString("base64");
    const req = (h: Record<string, string> = {}) => new Request("https://x/token", { method: "POST", headers: h });
    expect(await authenticateClient(req({ authorization: basic }), {})).toMatchObject({ client_id: id });
    expect(await authenticateClient(req(), { client_id: id, client_secret: secret })).toMatchObject({ client_id: id });
    expect(await authenticateClient(req(), { client_id: id, client_secret: "wrong" })).toBeNull();
    expect(await authenticateClient(req(), { client_id: id })).toBeNull();
    expect(await authenticateClient(req(), { client_id: "unknown" })).toBeNull();
  });

  it("rejects bad metadata", async () => {
    expect(await registerClient({ redirect_uris: ["http://evil.example/cb"] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(await registerClient({ redirect_uris: [] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(await registerClient({ redirect_uris: ["https://a/cb"], grant_types: ["client_credentials"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(await registerClient({ redirect_uris: ["https://a/cb"], response_types: ["token"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(db.tables.oauth_clients).toHaveLength(0);
  });
});

describe("requireApiKey with OAuth tokens", () => {
  it("verifies fxat_ tokens with verify_oauth_token and rate limits per grant", async () => {
    const { requireApiKey } = await import("@/lib/api/auth");
    rpc.mockReset();
    rpc.mockImplementation(async (fn: string) =>
      fn === "verify_oauth_token"
        ? { data: { grant_id: "g1", client_id: "c1", workspace_id: "ws", user_id: "u", role: "manager", scopes: ["campaigns:read"] }, error: null }
        : { data: true, error: null },
    );
    const token = "fxat_" + "t".repeat(43);
    const ctx = await requireApiKey(new Request("https://x", { headers: { authorization: `Bearer ${token}` } }), "campaigns:read");
    expect(ctx).toMatchObject({ keyId: null, grantId: "g1", workspaceId: "ws" });
    expect(rpc).toHaveBeenCalledWith("verify_oauth_token", expect.objectContaining({ p_token: token }));
    expect(rpc).toHaveBeenCalledWith("check_rate_limit", expect.objectContaining({ p_key: "api:oauth:g1" }));
  });
});
