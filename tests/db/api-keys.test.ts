import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

/** Run as the API server (service role, RLS bypassed but grants enforced). */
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

describe.skipIf(!dbEnabled)("API keys", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, manager: string, member: string, outsider: string;
  let ws: string, otherWs: string;

  const create = (uid: string, wsId: string, scopes = ["campaigns:read", "prospects:write"], name = "Claude") =>
    asUser(pool, uid, (c) => c.query("select create_api_key($1, $2, $3) as k", [wsId, name, scopes])).then((r) => r.rows[0].k);
  const verify = (secret: string, client: string | null = "claude-code") =>
    asService(pool, (c) => c.query("select verify_api_key($1, $2) as v", [secret, client])).then((r) => r.rows[0].v);

  beforeAll(async () => {
    db = await createTestDatabase("api_keys");
    pool = db.pool;
    owner = await createUser(pool, "owner@a.com");
    manager = await createUser(pool, "manager@a.com");
    member = await createUser(pool, "member@a.com");
    outsider = await createUser(pool, "out@b.com");
    const a = await asUser(pool, owner, (c) => c.query("select create_company('Acme') as r"));
    ws = a.rows[0].r.workspace_id;
    const companyA = a.rows[0].r.company_id;
    otherWs = (await asUser(pool, outsider, (c) => c.query("select create_company('Beta') as r"))).rows[0].r.workspace_id;
    await pool.query("insert into company_members (company_id, user_id, role) values ($1,$2,'member'),($1,$3,'member')", [companyA, manager, member]);
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'manager'),($1,$3,'member')", [ws, manager, member]);
  });
  afterAll(async () => db?.drop());

  it("creates a key, returns the secret once, and stores only a hash", async () => {
    const k = await create(manager, ws);
    expect(k.secret).toMatch(/^fxa_[A-Za-z0-9_-]{43}$/);
    expect(k.prefix).toBe(k.secret.slice(0, 12));
    const row = (await pool.query("select key_hash, scopes from api_keys where id = $1", [k.id])).rows[0];
    expect(row.key_hash).not.toContain(k.secret);
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.scopes).toEqual(["campaigns:read", "prospects:write"]);
    const audit = await pool.query("select action from audit_logs where api_key_id = $1", [k.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(["api_key.created"]);
  });

  it("verifies a valid key and records the client", async () => {
    const k = await create(manager, ws);
    const v = await verify(k.secret, "cursor");
    expect(v).toMatchObject({ key_id: k.id, workspace_id: ws, user_id: manager, role: "manager", scopes: ["campaigns:read", "prospects:write"] });
    const row = (await pool.query("select last_used_at, last_used_client from api_keys where id = $1", [k.id])).rows[0];
    expect(row.last_used_at).not.toBeNull();
    expect(row.last_used_client).toBe("cursor");
  });

  it("rejects malformed, unknown, revoked and expired keys", async () => {
    expect(await verify("nope")).toBeNull();
    expect(await verify("fxa_" + "A".repeat(43))).toBeNull();

    const k = await create(manager, ws);
    expect(await asUser(pool, manager, (c) => c.query("select revoke_api_key($1) as r", [k.id])).then((r) => r.rows[0].r)).toBe(true);
    expect(await verify(k.secret)).toBeNull();
    // idempotent
    expect(await asUser(pool, manager, (c) => c.query("select revoke_api_key($1) as r", [k.id])).then((r) => r.rows[0].r)).toBe(false);

    const e = await create(manager, ws);
    await pool.query("update api_keys set expires_at = now() - interval '1 second' where id = $1", [e.id]);
    expect(await verify(e.secret)).toBeNull();
  });

  it("only managers and above can create keys, and only in their own workspace", async () => {
    await expect(create(member, ws)).rejects.toThrow(/not allowed/);
    await expect(create(outsider, ws)).rejects.toThrow(/not allowed/);
    await expect(create(manager, otherWs)).rejects.toThrow(/not allowed/);
  });

  it("rejects unknown scopes and past expiry dates", async () => {
    await expect(create(manager, ws, ["admin:all"])).rejects.toThrow(/check constraint/);
    await expect(
      asUser(pool, manager, (c) => c.query("select create_api_key($1, 'x', array['campaigns:read'], now() - interval '1 day')", [ws])),
    ).rejects.toThrow(/future/);
  });

  it("stops working when the creator loses access", async () => {
    const temp = await createUser(pool, "temp@a.com");
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'manager')", [ws, temp]);
    const k = await create(temp, ws);
    expect(await verify(k.secret)).not.toBeNull();
    await pool.query("update workspace_members set role = 'member' where workspace_id = $1 and user_id = $2", [ws, temp]);
    expect(await verify(k.secret)).toBeNull();
    await pool.query("update workspace_members set role = 'manager' where workspace_id = $1 and user_id = $2", [ws, temp]);
    expect(await verify(k.secret)).not.toBeNull();
    await pool.query("delete from workspace_members where workspace_id = $1 and user_id = $2", [ws, temp]);
    expect(await verify(k.secret)).toBeNull();
  });

  it("hides key_hash and other people's keys from clients", async () => {
    const mine = await create(manager, ws);
    const ownerKey = await create(owner, ws);
    await expect(asUser(pool, manager, (c) => c.query("select key_hash from api_keys"))).rejects.toThrow(/permission denied/);

    const seenByManager = await asUser(pool, manager, (c) => c.query("select id from api_keys"));
    const ids = seenByManager.rows.map((r) => r.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(ownerKey.id);

    const seenByOwner = await asUser(pool, owner, (c) => c.query("select id from api_keys"));
    expect(seenByOwner.rows.map((r) => r.id)).toEqual(expect.arrayContaining([mine.id, ownerKey.id]));

    const seenByOutsider = await asUser(pool, outsider, (c) => c.query("select id from api_keys"));
    expect(seenByOutsider.rows).toHaveLength(0);
    const seenByMember = await asUser(pool, member, (c) => c.query("select id from api_keys"));
    expect(seenByMember.rows).toHaveLength(0);
  });

  it("blocks direct writes and client calls to verify_api_key", async () => {
    await expect(
      asUser(pool, owner, (c) =>
        c.query("insert into api_keys (workspace_id, name, prefix, key_hash, scopes, created_by) values ($1,'x','x','x',array['campaigns:read'],$2)", [ws, owner]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("update api_keys set revoked_at = null"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select verify_api_key('fxa_x')"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select workspace_role_for($1, $2)", [ws, owner]))).rejects.toThrow(/permission denied/);
  });

  it("lets admins revoke anyone's key but not managers revoke others' keys", async () => {
    const ownerKey = await create(owner, ws);
    await expect(asUser(pool, manager, (c) => c.query("select revoke_api_key($1)", [ownerKey.id]))).rejects.toThrow(/not found/);
    const mgrKey = await create(manager, ws);
    expect(await asUser(pool, owner, (c) => c.query("select revoke_api_key($1) as r", [mgrKey.id])).then((r) => r.rows[0].r)).toBe(true);
    await expect(asUser(pool, outsider, (c) => c.query("select revoke_api_key($1)", [ownerKey.id]))).rejects.toThrow(/not found/);
  });

  it("caps active keys per workspace", async () => {
    const active = Number((await pool.query("select count(*) from api_keys where workspace_id = $1 and revoked_at is null and (expires_at is null or expires_at > now())", [ws])).rows[0].count);
    for (let i = active; i < 25; i++) await create(owner, ws, ["campaigns:read"], `k${i}`);
    await expect(create(owner, ws)).rejects.toThrow(/too many/);
  });
});
