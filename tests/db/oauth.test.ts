import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

async function asService<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role service_role");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

const CLIENT = "fxc_test_client";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const LOOPBACK = "http://127.0.0.1:33418/callback";

describe.skipIf(!dbEnabled)("OAuth", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, manager: string, member: string;
  let ws: string;

  const authorize = (uid: string, challenge: string, o: { redirect?: string; scopes?: string[]; workspace?: string } = {}) =>
    asUser(pool, uid, (c) =>
      c.query("select oauth_create_auth_code($1, $2, $3, $4, $5, $6) as code", [
        CLIENT, o.workspace ?? ws, o.redirect ?? REDIRECT, challenge, o.scopes ?? ["campaigns:read", "prospects:write"], "https://app.test/mcp",
      ]),
    ).then((r) => r.rows[0].code as string);
  const exchange = (code: string, verifier: string, redirect = REDIRECT, client = CLIENT) =>
    asService(pool, (c) => c.query("select oauth_exchange_code($1, $2, $3, $4) as t", [code, client, redirect, verifier])).then((r) => r.rows[0].t);
  const refresh = (token: string, client = CLIENT) =>
    asService(pool, (c) => c.query("select oauth_refresh($1, $2) as t", [token, client])).then((r) => r.rows[0].t);
  const verify = (token: string) =>
    asService(pool, (c) => c.query("select verify_oauth_token($1, 'claude') as v", [token])).then((r) => r.rows[0].v);
  async function connect(uid = manager) {
    const p = pkce();
    const code = await authorize(uid, p.challenge);
    return exchange(code, p.verifier);
  }

  beforeAll(async () => {
    db = await createTestDatabase("oauth");
    pool = db.pool;
    owner = await createUser(pool, "owner@a.com");
    manager = await createUser(pool, "manager@a.com");
    member = await createUser(pool, "member@a.com");
    const a = await asUser(pool, owner, (c) => c.query("select create_company('Acme') as r"));
    ws = a.rows[0].r.workspace_id;
    await pool.query("insert into company_members (company_id, user_id, role) values ($1,$2,'member'),($1,$3,'member')", [a.rows[0].r.company_id, manager, member]);
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'manager'),($1,$3,'member')", [ws, manager, member]);
    await pool.query("insert into oauth_clients (client_id, client_name, redirect_uris) values ($1, 'Claude', $2)", [CLIENT, [REDIRECT, "http://127.0.0.1/callback"]]);
  });
  afterAll(async () => db?.drop());

  it("runs the full authorization code + PKCE flow", async () => {
    const t = await connect();
    expect(t.access_token).toMatch(/^fxat_[A-Za-z0-9_-]{43}$/);
    expect(t.refresh_token).toMatch(/^fxrt_[A-Za-z0-9_-]{43}$/);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "campaigns:read prospects:write" });
    const v = await verify(t.access_token);
    expect(v).toMatchObject({ workspace_id: ws, user_id: manager, role: "manager", client_id: CLIENT, scopes: ["campaigns:read", "prospects:write"] });
    const stored = await pool.query("select count(*) from oauth_access_tokens where token_hash like '%' || $1 || '%'", [t.access_token]);
    expect(Number(stored.rows[0].count)).toBe(0);
    const audit = await pool.query("select action from audit_logs where oauth_grant_id = $1", [v.grant_id]);
    expect(audit.rows.map((r) => r.action)).toEqual(["oauth.connected"]);
  });

  it("rejects a wrong PKCE verifier, redirect URI or client, and burns the code", async () => {
    const p = pkce();
    let code = await authorize(manager, p.challenge);
    expect(await exchange(code, pkce().verifier)).toEqual({ error: "invalid_grant" });
    expect(await exchange(code, p.verifier)).toEqual({ error: "invalid_grant" }); // burned

    code = await authorize(manager, p.challenge);
    expect(await exchange(code, p.verifier, "https://evil.example/cb")).toEqual({ error: "invalid_grant" });
    code = await authorize(manager, p.challenge);
    expect(await exchange(code, p.verifier, REDIRECT, "someone_else")).toEqual({ error: "invalid_grant" });
  });

  it("revokes the grant when a used code is replayed", async () => {
    const p = pkce();
    const code = await authorize(manager, p.challenge);
    const t = await exchange(code, p.verifier);
    expect(await verify(t.access_token)).not.toBeNull();
    expect(await exchange(code, p.verifier)).toEqual({ error: "invalid_grant" });
    expect(await verify(t.access_token)).toBeNull();
  });

  it("expires codes", async () => {
    const p = pkce();
    const code = await authorize(manager, p.challenge);
    await pool.query("update oauth_auth_codes set expires_at = now() - interval '1 second' where used_at is null");
    expect(await exchange(code, p.verifier)).toEqual({ error: "invalid_grant" });
  });

  it("rotates refresh tokens and revokes the grant on reuse", async () => {
    const t1 = await connect();
    const t2 = await refresh(t1.refresh_token);
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect(await verify(t2.access_token)).not.toBeNull();
    expect(await verify(t1.access_token)).not.toBeNull(); // old access token lives until it expires

    // Reusing the rotated-out token looks like theft: everything stops working.
    expect(await refresh(t1.refresh_token)).toEqual({ error: "invalid_grant" });
    expect(await verify(t2.access_token)).toBeNull();
    expect(await refresh(t2.refresh_token)).toEqual({ error: "invalid_grant" });
  });

  it("refresh requires the same client", async () => {
    const t = await connect();
    expect(await refresh(t.refresh_token, "other_client")).toEqual({ error: "invalid_grant" });
    expect((await refresh(t.refresh_token)).access_token).toBeTruthy();
  });

  it("expires access tokens", async () => {
    const t = await connect();
    await pool.query("update oauth_access_tokens set expires_at = now() - interval '1 second'");
    expect(await verify(t.access_token)).toBeNull();
  });

  it("only managers can authorize, only for their workspace and registered redirects", async () => {
    const p = pkce();
    await expect(authorize(member, p.challenge)).rejects.toThrow(/not allowed/);
    const other = await createUser(pool, "other@b.com");
    const otherWs = (await asUser(pool, other, (c) => c.query("select create_company('Beta') as r"))).rows[0].r.workspace_id;
    await expect(authorize(manager, p.challenge, { workspace: otherWs })).rejects.toThrow(/not allowed/);
    await expect(authorize(manager, p.challenge, { redirect: "https://evil.example/cb" })).rejects.toThrow(/redirect_uri/);
    await expect(authorize(manager, "short")).rejects.toThrow(/code_challenge/);
    await expect(authorize(manager, p.challenge, { scopes: ["admin:all"] })).rejects.toThrow(/scope/);
  });

  it("accepts loopback redirects on any port (RFC 8252)", async () => {
    const p = pkce();
    const code = await authorize(manager, p.challenge, { redirect: LOOPBACK.replace("/callback", "/callback") });
    expect((await exchange(code, p.verifier, LOOPBACK)).access_token).toBeTruthy();
    await expect(authorize(manager, p.challenge, { redirect: "http://127.0.0.1:5000/other" })).rejects.toThrow(/redirect_uri/);
  });

  it("stops working when the user loses the manager role", async () => {
    const temp = await createUser(pool, "temp@a.com");
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'manager')", [ws, temp]);
    const t = await connect(temp);
    expect(await verify(t.access_token)).not.toBeNull();
    await pool.query("update workspace_members set role = 'member' where user_id = $1", [temp]);
    expect(await verify(t.access_token)).toBeNull();
    expect(await refresh(t.refresh_token)).toEqual({ error: "invalid_grant" });
  });

  it("lets users revoke their connected apps, and admins revoke anyone's", async () => {
    const mine = await connect(manager);
    const ownerT = await connect(owner);
    const mineId = (await verify(mine.access_token)).grant_id;
    const ownerId = (await verify(ownerT.access_token)).grant_id;

    await expect(asUser(pool, manager, (c) => c.query("select revoke_oauth_grant($1)", [ownerId]))).rejects.toThrow(/not found/);
    expect((await asUser(pool, owner, (c) => c.query("select revoke_oauth_grant($1) as r", [mineId]))).rows[0].r).toBe(true);
    expect(await verify(mine.access_token)).toBeNull();
    expect(await refresh(mine.refresh_token)).toEqual({ error: "invalid_grant" });
  });

  it("supports RFC 7009 revocation by token", async () => {
    const t = await connect();
    await asService(pool, (c) => c.query("select oauth_revoke_token($1, $2)", [t.refresh_token, CLIENT]));
    expect(await verify(t.access_token)).toBeNull();
    const t2 = await connect();
    await asService(pool, (c) => c.query("select oauth_revoke_token($1, $2)", [t2.access_token, CLIENT]));
    expect(await verify(t2.access_token)).toBeNull();
  });

  it("hides secrets and other users' grants from clients", async () => {
    await connect(owner);
    await expect(asUser(pool, manager, (c) => c.query("select refresh_token_hash from oauth_grants"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, manager, (c) => c.query("select client_secret_hash from oauth_clients"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, manager, (c) => c.query("select * from oauth_access_tokens"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, manager, (c) => c.query("select * from oauth_auth_codes"))).rejects.toThrow(/permission denied/);
    const seen = await asUser(pool, manager, (c) => c.query("select user_id from oauth_grants"));
    expect(new Set(seen.rows.map((r) => r.user_id))).toEqual(new Set([manager]));
    const asOwner = await asUser(pool, owner, (c) => c.query("select distinct user_id from oauth_grants"));
    expect(asOwner.rows.length).toBeGreaterThan(1);
    await expect(asUser(pool, owner, (c) => c.query("select verify_oauth_token('x')"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select oauth_exchange_code('a','b','c','d')"))).rejects.toThrow(/permission denied/);
  });
});
