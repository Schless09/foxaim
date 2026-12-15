import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("MpcBrain tables", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, ws: string, otherWs: string;

  beforeAll(async () => {
    db = await createTestDatabase("mpc");
    pool = db.pool;
    owner = await createUser(pool, "a@x.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('A') as r"))).rows[0].r.workspace_id;
    const other = await createUser(pool, "b@x.com");
    otherWs = (await asUser(pool, other, (c) => c.query("select create_company('B') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  it("is off for every workspace until switched on", async () => {
    expect((await pool.query("select mpc_enabled from workspace_settings where workspace_id = $1", [ws])).rows[0].mpc_enabled).toBe(false);
  });

  it("keeps one interview per Fathom call per workspace, pending by default", async () => {
    await pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [ws]);
    await expect(pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [ws])).rejects.toThrow(/unique/);
    await pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [otherWs]);
    expect((await pool.query("select decision from mpc_interviews where workspace_id = $1", [ws])).rows).toEqual([{ decision: "pending" }]);
    await expect(pool.query("update mpc_interviews set decision = 'maybe' where workspace_id = $1", [ws])).rejects.toThrow(/check/);
  });

  it("dedupes candidates by email (any case) and won't link another workspace's candidate", async () => {
    const cand = (await pool.query("insert into mpc_candidates (workspace_id, full_name, primary_email) values ($1, 'Jane', 'Jane@x.com') returning id", [ws])).rows[0].id;
    await expect(pool.query("insert into mpc_candidates (workspace_id, full_name, primary_email) values ($1, 'Jane 2', 'jane@X.com')", [ws])).rejects.toThrow(/unique/);
    await expect(pool.query("update mpc_interviews set candidate_id = $1 where workspace_id = $2", [cand, otherWs])).rejects.toThrow(/foreign key/);
    await pool.query("update mpc_interviews set candidate_id = $1, decision = 'mpc' where workspace_id = $2", [cand, ws]);
    await pool.query("insert into mpc_context_items (workspace_id, candidate_id, kind, source, external_id, content_text) values ($1, $2, 'transcript', 'fathom', '42', 'hi')", [ws, cand]);
    await expect(pool.query("insert into mpc_context_items (workspace_id, candidate_id, kind, source, external_id, content_text) values ($1, $2, 'transcript', 'fathom', '42', 'hi')", [ws, cand])).rejects.toThrow(/unique/);
    // Deleting the candidate drops their context and unlinks the interview (its decision stays).
    await pool.query("delete from mpc_candidates where id = $1", [cand]);
    expect((await pool.query("select count(*)::int as n from mpc_context_items")).rows[0].n).toBe(0);
    expect((await pool.query("select decision, candidate_id from mpc_interviews where workspace_id = $1", [ws])).rows).toEqual([{ decision: "mpc", candidate_id: null }]);
  });

  it("lets members read their workspace's rows only, and nobody write directly", async () => {
    expect((await asUser(pool, owner, (c) => c.query("select fathom_recording_id from mpc_interviews"))).rows).toEqual([{ fathom_recording_id: "42" }]);
    const stranger = await createUser(pool, "c@x.com");
    expect((await asUser(pool, stranger, (c) => c.query("select * from mpc_interviews"))).rows).toHaveLength(0);
    await expect(asUser(pool, owner, (c) => c.query("update mpc_interviews set decision = 'not_mpc'"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("insert into mpc_candidates (workspace_id, full_name) values ($1, 'x')", [ws]))).rejects.toThrow(/permission denied/);
  });
});
