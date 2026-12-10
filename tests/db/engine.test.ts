import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("sending safety gate (engine_claim_job)", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, account: string;
  // Wednesday 2026-12-02 10:00 UTC — inside default Mon-Fri 09:00-17:30 window
  const NOW = "2026-12-02T10:00:00Z";
  let n = 0;

  const job = async (action = "connection_request", acct = account) =>
    (await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,$3,$4) returning id", [ws, acct, action, `k${n++}`])).rows[0].id as string;
  const claim = async (id: string, now = NOW) => (await pool.query("select engine_claim_job($1, $2) as r", [id, now])).rows[0].r;

  beforeAll(async () => {
    db = await createTestDatabase("engine");
    pool = db.pool;
    const u = await createUser(pool, "u@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('X') as r"))).rows[0].r.workspace_id;
    await pool.query("update workspace_settings set test_mode = false where workspace_id = $1", [ws]);
  });
  afterAll(async () => db?.drop());

  beforeEach(async () => {
    account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1, $2, 'running') returning id", [ws, `acc_${n++}`])).rows[0].id;
    await pool.query("update account_settings set daily_invite_limit = 3, daily_action_limit = 5, min_interval_seconds = 60, max_interval_seconds = 60, cooldown_after_actions = 0 where account_id = $1", [account]);
  });

  it("claims a job and consumes quota", async () => {
    const id = await job();
    const r = await claim(id);
    expect(r.ok).toBe(true);
    const u = await pool.query("select invites, total_actions from account_daily_usage where account_id = $1", [account]);
    expect(u.rows[0]).toEqual({ invites: 1, total_actions: 1 });
    expect((await claim(id)).reason).toBe("not_scheduled");
  });

  it("enforces pacing between actions", async () => {
    await claim(await job());
    const second = await claim(await job());
    expect(second.reason).toBe("pacing");
    const later = await claim(await job(), "2026-12-02T10:02:00Z");
    expect(later.ok).toBe(true);
  });

  it("defers outside working hours and on weekends", async () => {
    const r = await claim(await job(), "2026-12-02T20:00:00Z");
    expect(r.reason).toBe("outside_working_hours");
    expect(new Date(r.retry_at).toISOString()).toBe("2026-12-03T09:00:00.000Z");
    const sat = await claim(await job(), "2026-12-05T10:00:00Z");
    expect(new Date(sat.retry_at).toISOString()).toBe("2026-12-07T09:00:00.000Z");
  });

  it("respects the account timezone", async () => {
    await pool.query("update account_settings set timezone = 'America/New_York' where account_id = $1", [account]);
    // 10:00 UTC = 05:00 New York -> before window
    const r = await claim(await job());
    expect(r.reason).toBe("outside_working_hours");
    expect(new Date(r.retry_at).toISOString()).toBe("2026-12-02T14:00:00.000Z");
  });

  it("never exceeds daily ceilings under concurrent claims from many campaigns", async () => {
    await pool.query("update account_settings set min_interval_seconds = 60, max_interval_seconds = 60 where account_id = $1", [account]);
    await pool.query("update account_settings set daily_invite_limit = 3 where account_id = $1", [account]);
    const ids = await Promise.all(Array.from({ length: 20 }, () => job()));
    // stagger "now" so pacing doesn't hide the ceiling; each claim at a later minute
    const results = await Promise.all(ids.map((id, i) => claim(id, new Date(Date.parse(NOW) + i * 61_000).toISOString())));
    const ok = results.filter((r) => r.ok).length;
    expect(ok).toBeLessThanOrEqual(3);
    const u = await pool.query("select invites from account_daily_usage where account_id = $1", [account]);
    expect(u.rows[0].invites).toBeLessThanOrEqual(3);
    expect(results.some((r) => r.reason === "daily_invite_limit")).toBe(true);
  });

  it("holds connection requests while the account is at its pending-invitation cap", async () => {
    await pool.query("update account_settings set max_pending_invites = 10 where account_id = $1", [account]);
    await pool.query("update linkedin_accounts set pending_invites_count = 10 where id = $1", [account]);
    const held = await claim(await job());
    expect(held.reason).toBe("pending_invite_limit");
    expect(held.retry_at).toBeTruthy();
    // Messages still go out at the cap.
    expect((await claim(await job("message"))).ok).toBe(true);
    // A withdrawal brings it under the cap; the engine keeps the count current.
    await pool.query("select engine_adjust_pending_invites($1, -1)", [account]);
    expect((await pool.query("select pending_invites_count from linkedin_accounts where id = $1", [account])).rows[0].pending_invites_count).toBe(9);
    expect((await claim(await job(), "2026-12-02T10:02:00Z")).ok).toBe(true);
    // Cap 0 is off; an account never read (null) is never held.
    await pool.query("update linkedin_accounts set pending_invites_count = 999, next_action_at = null where id = $1", [account]);
    await pool.query("update account_settings set max_pending_invites = 0 where account_id = $1", [account]);
    expect((await claim(await job(), "2026-12-02T10:04:00Z")).ok).toBe(true);
    await pool.query("update account_settings set max_pending_invites = 10 where account_id = $1", [account]);
    await pool.query("update linkedin_accounts set pending_invites_count = null, next_action_at = null where id = $1", [account]);
    await pool.query("select engine_adjust_pending_invites($1, 1)", [account]);
    expect((await claim(await job(), "2026-12-02T10:06:00Z")).ok).toBe(true);
  });

  it("parallel claims of the same job succeed at most once", async () => {
    const id = await job();
    const results = await Promise.all(Array.from({ length: 8 }, () => claim(id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("blocks paused, unhealthy accounts and emergency stop", async () => {
    await pool.query("update linkedin_accounts set is_paused = true where id = $1", [account]);
    expect((await claim(await job())).reason).toBe("account_unavailable");
    await pool.query("update linkedin_accounts set is_paused = false, status = 'disconnected' where id = $1", [account]);
    expect((await claim(await job())).reason).toBe("account_unavailable");
    await pool.query("update linkedin_accounts set status = 'running' where id = $1", [account]);
    await pool.query("update workspace_settings set emergency_stop = true where workspace_id = $1", [ws]);
    expect((await claim(await job())).reason).toBe("emergency_stop");
    await pool.query("update workspace_settings set emergency_stop = false where workspace_id = $1", [ws]);
  });

  it("manual replies skip pacing but respect message ceilings", async () => {
    await pool.query("update account_settings set daily_message_limit = 1 where account_id = $1", [account]);
    await claim(await job("connection_request"));
    expect((await claim(await job("manual_message"))).ok).toBe(true); // pacing skipped
    const r = await claim(await job("manual_message"));
    expect(r).toMatchObject({ ok: false, reason: "daily_message_limit", final: true });
  });

  it("marks stale executing jobs unknown instead of retrying them", async () => {
    const id = await job();
    await claim(id);
    await pool.query("update sending_jobs set claimed_at = now() - interval '1 hour' where id = $1", [id]);
    await pool.query("select engine_mark_stale_jobs()");
    expect((await pool.query("select status from sending_jobs where id = $1", [id])).rows[0].status).toBe("unknown");
  });

  it("idempotency key prevents duplicate jobs for the same step", async () => {
    await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'message','cp:1:step:1')", [ws, account]);
    await expect(
      pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'message','cp:1:step:1')", [ws, account]),
    ).rejects.toThrow(/duplicate key/);
  });
  it("deleting a prospect cancels their outreach but keeps manual replies", async () => {
    const prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'d','del/1') returning id", [ws])).rows[0].id;
    const other = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'d','del/2') returning id", [ws])).rows[0].id;
    const campaign = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Del','active') returning id", [ws])).rows[0].id;
    const cp = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'in_progress') returning id", [ws, campaign, prospect, account])).rows[0].id;
    const cpOther = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'in_progress') returning id", [ws, campaign, other, account])).rows[0].id;
    const mk = async (action: string, p: string, c: string | null) =>
      (await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key, prospect_id, campaign_id, campaign_prospect_id) values ($1,$2,$3,$4,$5,$6,$7) returning id", [ws, account, action, `del${n++}`, p, c ? campaign : null, c])).rows[0].id as string;
    const step = await mk("message", prospect, cp);
    const manual = await mk("manual_message", prospect, null);
    const untouched = await mk("message", other, cpOther);

    await pool.query("update prospects set deleted_at = now() where id = $1", [prospect]);

    const status = async (id: string) => (await pool.query("select status, last_error from sending_jobs where id = $1", [id])).rows[0];
    expect(await status(step)).toEqual({ status: "cancelled", last_error: "prospect_deleted" });
    expect((await status(manual)).status).toBe("scheduled");
    expect((await status(untouched)).status).toBe("scheduled");
    const cps = await pool.query("select id, status from campaign_prospects where id in ($1,$2) order by id = $1 desc", [cp, cpOther]);
    expect(cps.rows.map((r) => r.status)).toEqual(["skipped", "in_progress"]);
  });
});
