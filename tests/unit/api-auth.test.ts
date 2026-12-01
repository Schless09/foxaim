import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const rpc = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
vi.mock("@/lib/auth/context", () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  AuthError: class AuthError extends Error {},
}));

const { requireApiKey, withApi } = await import("@/lib/api/auth");
const { ApiError, detectClient, extractApiKey, parseJson } = await import("@/lib/api/http");
const { IngestError } = await import("@/lib/prospects/ingest");

const KEY = "fxa_" + "a".repeat(43);
const principal = { key_id: "k1", workspace_id: "ws1", user_id: "u1", role: "manager", scopes: ["campaigns:read", "prospects:write"] };
const req = (headers: Record<string, string> = {}) => new Request("https://x/api/v1/test", { headers });

describe("extractApiKey", () => {
  it("reads bearer and x-api-key headers", () => {
    expect(extractApiKey(new Headers({ authorization: `Bearer ${KEY}` }))).toBe(KEY);
    expect(extractApiKey(new Headers({ authorization: `bearer   ${KEY}` }))).toBe(KEY);
    expect(extractApiKey(new Headers({ "x-api-key": KEY }))).toBe(KEY);
  });
  it("rejects malformed keys and other schemes", () => {
    expect(extractApiKey(new Headers({ authorization: `Basic ${KEY}` }))).toBeNull();
    expect(extractApiKey(new Headers({ authorization: "Bearer fxa_short" }))).toBeNull();
    expect(extractApiKey(new Headers())).toBeNull();
  });
});

describe("detectClient", () => {
  it("prefers an explicit client name, then the user agent", () => {
    expect(detectClient(new Headers({ "x-foxaim-client": "My Script!" }))).toBe("my-script-");
    expect(detectClient(new Headers({ "user-agent": "Cursor/1.2" }), "claude-code")).toBe("claude-code");
    expect(detectClient(new Headers({ "user-agent": "claude-code/2.0" }))).toBe("claude-code");
    expect(detectClient(new Headers({ "user-agent": "Cursor/1.2" }))).toBe("cursor");
    expect(detectClient(new Headers({ "user-agent": "codex_cli_rs/0.9" }))).toBe("codex");
    expect(detectClient(new Headers({ "user-agent": "curl/8.5" }))).toBe("curl");
    expect(detectClient(new Headers())).toBe("unknown");
  });
});

describe("requireApiKey", () => {
  beforeEach(() => {
    rpc.mockReset();
    rpc.mockImplementation(async (fn: string) => (fn === "verify_api_key" ? { data: principal, error: null } : { data: true, error: null }));
  });

  it("returns the workspace context for a valid key", async () => {
    const ctx = await requireApiKey(req({ authorization: `Bearer ${KEY}`, "user-agent": "Cursor/1" }), "prospects:write");
    expect(ctx).toMatchObject({ keyId: "k1", workspaceId: "ws1", userId: "u1", role: "manager", client: "cursor" });
    expect(rpc).toHaveBeenCalledWith("verify_api_key", { p_secret: KEY, p_client: "cursor" });
    expect(rpc).toHaveBeenCalledWith("check_rate_limit", { p_key: "api:k1", p_limit: 120, p_window_seconds: 60 });
  });

  it("401s on a missing or unknown key without hitting the database for malformed ones", async () => {
    await expect(requireApiKey(req())).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(requireApiKey(req({ authorization: `Bearer ${KEY}` }))).rejects.toMatchObject({ status: 401 });
  });

  it("403s when a scope is missing", async () => {
    await expect(requireApiKey(req({ authorization: `Bearer ${KEY}` }), ["campaigns:read", "prospects:read"])).rejects.toMatchObject({
      status: 403,
      code: "insufficient_scope",
    });
  });

  it("429s when over the rate limit, and fails open on limiter errors", async () => {
    rpc.mockImplementation(async (fn: string) => (fn === "verify_api_key" ? { data: principal, error: null } : { data: false, error: null }));
    await expect(requireApiKey(req({ authorization: `Bearer ${KEY}` }))).rejects.toMatchObject({ status: 429, headers: { "Retry-After": "60" } });
    rpc.mockImplementation(async (fn: string) => (fn === "verify_api_key" ? { data: principal, error: null } : { data: null, error: { message: "down" } }));
    await expect(requireApiKey(req({ authorization: `Bearer ${KEY}` }))).resolves.toMatchObject({ keyId: "k1" });
  });

  it("500s when verification itself fails", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(requireApiKey(req({ authorization: `Bearer ${KEY}` }))).rejects.toMatchObject({ status: 500 });
  });
});

describe("withApi", () => {
  it("maps errors to JSON with a request id", async () => {
    const h = withApi(async () => {
      throw new ApiError(401, "unauthorized", "nope", undefined, { "WWW-Authenticate": "Bearer" });
    });
    const res = await h(req());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "nope" } });
  });

  it("maps ingest errors to HTTP statuses and hides unexpected errors", async () => {
    const closed = await withApi(async () => {
      throw new IngestError("campaign_closed", "closed");
    })(req());
    expect(closed.status).toBe(409);
    expect((await closed.json()).error.code).toBe("campaign_closed");

    const boom = await withApi(async () => {
      throw new Error("secret internals");
    })(req());
    expect(boom.status).toBe(500);
    expect(JSON.stringify(await boom.json())).not.toContain("secret");
  });

  it("returns 400 with field paths for invalid bodies", async () => {
    const schema = z.object({ campaign_id: z.string().uuid() });
    const h = withApi(async (r: Request) => Response.json(await parseJson(r, schema)));
    const bad = await h(new Request("https://x", { method: "POST", body: JSON.stringify({ campaign_id: "x" }) }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.details[0].path).toBe("campaign_id");
    const notJson = await h(new Request("https://x", { method: "POST", body: "{" }));
    expect(notJson.status).toBe(400);
    const ok = await h(new Request("https://x", { method: "POST", body: JSON.stringify({ campaign_id: crypto.randomUUID() }) }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });
});
