import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("Instantly email threads schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, other: string, member: string, outsider: string;

  beforeAll(async () => {
    db = await createTestDatabase("instantly");
    pool = db.pool;
    member = await createUser(pool, "m@x.com");
    ws = (await asUser(pool, member, (c) => c.query("select create_company('I') as r"))).rows[0].r.workspace_id;
    outsider = await createUser(pool, "o@y.com");
    other = (await asUser(pool, outsider, (c) => c.query("select create_company('O') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  const thread = (workspace: string, threadId: string, extra: Record<string, unknown> = {}) => {
    const row = { workspace_id: workspace, channel: "instantly", instantly_key_env: "INSTANTLY_API_KEY", instantly_org_id: "org1", thread_id: threadId, mailbox: "box@x.com", lead_email: "lead@y.com", ...extra };
    const cols = Object.keys(row);
    return pool.query(`insert into conversations (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row));
  };

  it("stores an email thread without a LinkedIn account, once per thread", async () => {
    const id = (await thread(ws, "t1")).rows[0].id;
    await expect(thread(ws, "t1")).rejects.toThrow(/duplicate/);
    const msg = "insert into messages (workspace_id, conversation_id, external_id, direction, body, sent_at) values ($1,$2,'e1','inbound','hi',now())";
    await pool.query(msg, [ws, id]);
    await expect(pool.query(msg, [ws, id])).rejects.toThrow(/duplicate/);
  });

  it("rejects incomplete rows", async () => {
    await expect(thread(ws, "t2", { mailbox: null })).rejects.toThrow(/conversations_channel_chk/);
    await expect(thread(ws, "t3", { instantly_key_env: "SOMETHING_ELSE" })).rejects.toThrow(/conversations_channel_chk/);
    await expect(pool.query("insert into conversations (workspace_id) values ($1)", [ws])).rejects.toThrow(/conversations_channel_chk/);
  });

  it("routes a mailbox to one workspace, and one catch-all per Instantly workspace", async () => {
    const route = "insert into instantly_routes (workspace_id, key_env, org_id, mailbox) values ($1,'INSTANTLY_API_KEY','org1',$2)";
    await pool.query(route, [ws, "nirat@x.com"]);
    await expect(pool.query(route, [other, "nirat@x.com"])).rejects.toThrow(/duplicate/);
    await pool.query(route, [other, null]);
    await expect(pool.query(route, [ws, null])).rejects.toThrow(/duplicate/);
  });

  it("keeps routes, Dover adds and events tenant-scoped", async () => {
    const conv = (await thread(ws, "t4")).rows[0].id;
    const add = "insert into dover_candidate_syncs (workspace_id, conversation_id) values ($1,$2)";
    await pool.query(add, [ws, conv]);
    await expect(pool.query(add, [ws, conv])).rejects.toThrow(/duplicate/);
    await expect(pool.query(add, [other, conv])).rejects.toThrow();
    await pool.query("insert into instantly_events (org_id, event_type, idempotency_key, payload) values ('org1','reply_received','k1','{}')");
    const seen = async (u: string, table: string) => (await asUser(pool, u, (c) => c.query(`select count(*)::int n from ${table}`))).rows[0].n;
    expect(await seen(member, "dover_candidate_syncs")).toBe(1);
    expect(await seen(outsider, "dover_candidate_syncs")).toBe(0);
    expect(await seen(member, "instantly_routes")).toBe(1);
    await expect(seen(member, "instantly_events")).rejects.toThrow(/permission/);
    await expect(pool.query("update workspace_settings set ashby_key_env = 'NOPE' where workspace_id = $1", [ws])).rejects.toThrow();
    await pool.query("update workspace_settings set ashby_key_env = 'HEALTHLEAP_ASHBY_API_KEY' where workspace_id = $1", [ws]);
    // Dover tokens are service-role only; note logs are readable by members.
    await pool.query("insert into dover_reply_logs (workspace_id, conversation_id, event_key) values ($1,$2,'inbound:m1')", [ws, conv]);
    await expect(pool.query("insert into dover_reply_logs (workspace_id, conversation_id, event_key) values ($1,$2,'inbound:m1')", [ws, conv])).rejects.toThrow(/duplicate/);
    expect(await seen(member, "dover_reply_logs")).toBe(1);
    expect(await seen(outsider, "dover_reply_logs")).toBe(0);
    await expect(seen(member, "dover_connections")).rejects.toThrow(/permission/);
    await expect(seen(member, "dover_oauth_states")).rejects.toThrow(/permission/);
  });
});
