import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("Atlas sync tables", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, ws: string, otherWs: string, prospect: string;

  beforeAll(async () => {
    db = await createTestDatabase("atlas");
    pool = db.pool;
    owner = await createUser(pool, "a@x.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('A') as r"))).rows[0].r.workspace_id;
    const other = await createUser(pool, "b@x.com");
    otherWs = (await asUser(pool, other, (c) => c.query("select create_company('B') as r"))).rows[0].r.workspace_id;
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'u','u') returning id", [ws])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  it("keeps the encrypted key away from every signed-in user, even admins", async () => {
    await pool.query("insert into atlas_connections (workspace_id, api_key_encrypted, key_hint, atlas_user_email) values ($1,'v1:secret','…1234','me@agency.com')", [ws]);
    await expect(asUser(pool, owner, (c) => c.query("select api_key_encrypted from atlas_connections"))).rejects.toThrow(/permission denied/);
  });

  it("queues each person once per workspace and shows the queue to the workspace only", async () => {
    await pool.query("insert into atlas_sync_items (workspace_id, prospect_id, audience) values ($1,$2,'recruiting')", [ws, prospect]);
    await expect(pool.query("insert into atlas_sync_items (workspace_id, prospect_id) values ($1,$2)", [ws, prospect])).rejects.toThrow(/unique/);
    // A prospect from another workspace can't be queued under this one.
    await expect(pool.query("insert into atlas_sync_items (workspace_id, prospect_id) values ($1,$2)", [otherWs, prospect])).rejects.toThrow(/foreign key/);
    expect((await asUser(pool, owner, (c) => c.query("select status, attempts from atlas_sync_items"))).rows).toEqual([{ status: "pending", attempts: 0 }]);
    const stranger = await createUser(pool, "c@x.com");
    expect((await asUser(pool, stranger, (c) => c.query("select * from atlas_sync_items"))).rows).toHaveLength(0);
    await expect(asUser(pool, owner, (c) => c.query("update atlas_sync_items set status = 'synced'"))).rejects.toThrow(/permission denied/);
  });

  it("notes each later message to Atlas once, visible to the workspace only", async () => {
    const account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_atlas','running') returning id", [ws])).rows[0].id;
    const conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id, prospect_id) values ($1,$2,'ACoAtlas',$3) returning id", [ws, account, prospect])).rows[0].id;
    await pool.query("insert into atlas_reply_logs (workspace_id, conversation_id, event_key) values ($1,$2,'inbound:m1')", [ws, conv]);
    await expect(pool.query("insert into atlas_reply_logs (workspace_id, conversation_id, event_key) values ($1,$2,'inbound:m1')", [ws, conv])).rejects.toThrow(/duplicate/);
    // A conversation from another workspace can't be logged under this one.
    await expect(pool.query("insert into atlas_reply_logs (workspace_id, conversation_id, event_key) values ($1,$2,'inbound:m2')", [otherWs, conv])).rejects.toThrow(/foreign key/);
    expect((await asUser(pool, owner, (c) => c.query("select status from atlas_reply_logs"))).rows).toEqual([{ status: "pending" }]);
    const stranger = await createUser(pool, "d@x.com");
    expect((await asUser(pool, stranger, (c) => c.query("select * from atlas_reply_logs"))).rows).toHaveLength(0);
    await expect(asUser(pool, owner, (c) => c.query("update atlas_reply_logs set status = 'logged'"))).rejects.toThrow(/permission denied/);
    await pool.query("delete from conversations where id = $1", [conv]);
    expect((await pool.query("select count(*)::int as n from atlas_reply_logs")).rows[0].n).toBe(0);
  });

  it("goes away with the prospect", async () => {
    await pool.query("delete from prospects where id = $1", [prospect]);
    expect((await pool.query("select count(*)::int as n from atlas_sync_items")).rows[0].n).toBe(0);
  });
});
