import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("call_scorecards", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  beforeAll(async () => {
    db = await createTestDatabase("scorecards");
    pool = db.pool;
  });
  afterAll(async () => db?.drop());

  it("keeps one scorecard per recording, offered first, with known statuses only", async () => {
    const add = () => pool.query("insert into call_scorecards (fathom_recording_id, occurred_at, share_url) values (42, now(), 'https://x') returning status, version");
    expect((await add()).rows).toEqual([{ status: "offered", version: 0 }]);
    await expect(add()).rejects.toThrow(/unique/);
    await expect(pool.query("update call_scorecards set status = 'maybe'")).rejects.toThrow(/check/);
  });

  it("is closed to signed-in users and open to the server", async () => {
    const user = await createUser(pool, "a@x.com");
    await expect(asUser(pool, user, (c) => c.query("select * from call_scorecards"))).rejects.toThrow(/permission denied/);
    const c = await pool.connect();
    try {
      await c.query("begin; set local role service_role");
      expect((await c.query("select * from call_scorecards")).rowCount).toBe(1);
      await c.query("rollback");
    } finally {
      c.release();
    }
  });

  it("holds one Fathom webhook at most, closed to signed-in users", async () => {
    await pool.query("insert into fathom_webhook default values");
    await expect(pool.query("insert into fathom_webhook default values")).rejects.toThrow(/unique/);
    await expect(pool.query("insert into fathom_webhook (singleton) values (false)")).rejects.toThrow(/check/);
    const user = await createUser(pool, "b@x.com");
    await expect(asUser(pool, user, (c) => c.query("select * from fathom_webhook"))).rejects.toThrow(/permission denied/);
  });
});
