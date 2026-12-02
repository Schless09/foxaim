import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("reply classification schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, prospect: string, other: string;

  beforeAll(async () => {
    db = await createTestDatabase("intents");
    pool = db.pool;
    const u = await createUser(pool, "i@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('I') as r"))).rows[0].r.workspace_id;
    other = await createUser(pool, "o@y.com");
    await asUser(pool, other, (c) => c.query("select create_company('O') as r"));
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'u','u') returning id", [ws])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  const insert = (ref: string | null, intent = "interested") =>
    pool.query(
      "insert into reply_classifications (workspace_id, prospect_id, channel, source_ref, intent, confidence, model) values ($1,$2,'linkedin',$3,$4,0.9,'m') on conflict (workspace_id, channel, source_ref) do nothing returning id",
      [ws, prospect, ref, intent],
    );

  it("deduplicates by message id (the upsert target used by the intake)", async () => {
    expect((await insert("msg_1")).rowCount).toBe(1);
    expect((await insert("msg_1")).rowCount).toBe(0);
    expect((await insert(null)).rowCount).toBe(1);
    expect((await insert(null)).rowCount).toBe(1);
  });

  it("rejects unknown intents and out-of-range confidence", async () => {
    await expect(insert("msg_2", "maybe")).rejects.toThrow(/check/);
    await expect(pool.query("insert into reply_classifications (workspace_id, channel, intent, confidence, model) values ($1,'email','other',1.5,'m')", [ws])).rejects.toThrow(/check|numeric/);
  });

  it("accepts intent tracks and keeps do-not-contact defaults off", async () => {
    const c = (await pool.query("insert into campaigns (workspace_id, name, reply_routes) values ($1,'C','{\"interested\":\"branch\"}') returning id, reply_routes", [ws])).rows[0];
    expect(c.reply_routes).toEqual({ interested: "branch" });
    await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, track) values ($1,$2,0,'email','intent_interested')", [ws, c.id]);
    await expect(pool.query("update campaigns set reply_routes = '[]' where id = $1", [c.id])).rejects.toThrow(/check/);
    expect((await pool.query("select do_not_contact from prospects where id = $1", [prospect])).rows[0].do_not_contact).toBe(false);
  });

  it("classifications are visible only inside the workspace", async () => {
    const rows = await asUser(pool, other, (cl) => cl.query("select id from reply_classifications"));
    expect(rows.rowCount).toBe(0);
  });
});
