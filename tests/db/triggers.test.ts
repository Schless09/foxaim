import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("campaign triggers schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string;

  beforeAll(async () => {
    db = await createTestDatabase("triggers");
    pool = db.pool;
    const u = await createUser(pool, "t@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('T') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  it("defaults keep today's behaviour", async () => {
    const c = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'C') returning *", [ws])).rows[0];
    expect(c).toMatchObject({ on_accept: "continue", on_not_accepted: "stop", invite_timeout_days: 30, on_linkedin_reply: "stop", on_email_reply: "stop" });
    const s = (await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action) values ($1,$2,0,'message') returning track", [ws, c.id])).rows[0];
    expect(s.track).toBe("main");
  });

  it("rejects unknown tracks and rules", async () => {
    const c = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'D') returning id", [ws])).rows[0].id;
    await expect(pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, track) values ($1,$2,0,'email','sideways')", [ws, c])).rejects.toThrow(/check/);
    await expect(pool.query("update campaigns set on_accept = 'stop' where id = $1", [c])).rejects.toThrow(/check/);
    await expect(pool.query("update campaigns set invite_timeout_days = 0 where id = $1", [c])).rejects.toThrow(/check/);
  });

  it("stores steps for every trigger track in one ordered list", async () => {
    const c = (await pool.query("insert into campaigns (workspace_id, name, on_accept) values ($1,'E','branch') returning id", [ws])).rows[0].id;
    for (const [i, t, a] of [[0, "main", "connection_request"], [1, "accepted", "email"], [2, "not_accepted", "email"], [3, "linkedin_reply", "email"], [4, "email_reply", "message"]] as const) {
      await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, track) values ($1,$2,$3,$4,$5)", [ws, c, i, a, t]);
    }
    const rows = (await pool.query("select track from campaign_steps where campaign_id = $1 order by position", [c])).rows.map((r) => r.track);
    expect(rows).toEqual(["main", "accepted", "not_accepted", "linkedin_reply", "email_reply"]);
  });
});
