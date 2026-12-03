import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("account connect links", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, ws: string;
  let n = 0;
  const link = async (maxUses: number | null) =>
    (await pool.query("insert into account_connect_links (workspace_id, created_by, token_hash, max_uses, expires_at) values ($1,$2,$3,$4, now() + interval '1 day') returning id", [ws, owner, `h${n++}`, maxUses])).rows[0].id as string;
  const consume = async (id: string) => (await pool.query("select consume_account_connect_link($1) as ok", [id])).rows[0].ok as boolean;

  beforeAll(async () => {
    db = await createTestDatabase("connect_links");
    pool = db.pool;
    owner = await createUser(pool, "owner@x.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('X') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  it("is invisible to signed-in users, even the workspace owner", async () => {
    await link(1);
    await expect(asUser(pool, owner, (c) => c.query("select * from account_connect_links"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select consume_account_connect_link(gen_random_uuid())"))).rejects.toThrow(/permission denied/);
  });

  it("counts uses atomically and stops at the limit", async () => {
    const single = await link(1);
    const results = await Promise.all(Array.from({ length: 5 }, () => consume(single)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await pool.query("select uses from account_connect_links where id = $1", [single])).rows[0].uses).toBe(1);
    const multi = await link(null);
    expect(await consume(multi)).toBe(true);
    expect(await consume(multi)).toBe(true);
  });

  it("refuses revoked links", async () => {
    const id = await link(null);
    await pool.query("update account_connect_links set revoked_at = now() where id = $1", [id]);
    expect(await consume(id)).toBe(false);
  });

  it("only stores well-formed logos", async () => {
    await pool.query("update workspaces set logo_data_url = 'data:image/png;base64,iVBORw0KGgo=' where id = $1", [ws]);
    await expect(pool.query("update workspaces set logo_data_url = 'javascript:alert(1)' where id = $1", [ws])).rejects.toThrow(/logo_data_url_check/);
  });
});
