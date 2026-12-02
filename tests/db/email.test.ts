import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("email safety gate (engine_claim_email_job)", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, account: string, mailbox: string, campaign: string, viewer: string, otherWs: string;
  const NOW = "2026-12-02T10:00:00Z"; // Wednesday, inside the default campaign window
  let n = 0;

  const job = async (opts: { mailbox?: string | null; campaign?: string | null; action?: string } = {}) =>
    (
      await pool.query(
        "insert into sending_jobs (workspace_id, account_id, action, idempotency_key, email_account_id, campaign_id, target_email) values ($1,$2,$3,$4,$5,$6,'ana@acme.com') returning id",
        [ws, account, opts.action ?? "email", `e${n++}`, opts.mailbox === undefined ? mailbox : opts.mailbox, opts.campaign === undefined ? campaign : opts.campaign],
      )
    ).rows[0].id as string;
  const claim = async (id: string, now = NOW) => (await pool.query("select engine_claim_email_job($1, $2) as r", [id, now])).rows[0].r;

  beforeAll(async () => {
    db = await createTestDatabase("email");
    pool = db.pool;
    const u = await createUser(pool, "owner@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('X') as r"))).rows[0].r.workspace_id;
    const u2 = await createUser(pool, "other@y.com");
    otherWs = (await asUser(pool, u2, (c) => c.query("select create_company('Y') as r"))).rows[0].r.workspace_id;
    viewer = u2;
    account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1, 'acc_li', 'running') returning id", [ws])).rows[0].id;
    campaign = (await pool.query("insert into campaigns (workspace_id, name) values ($1, 'C') returning id", [ws])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  beforeEach(async () => {
    mailbox = (
      await pool.query(
        "insert into email_accounts (workspace_id, unipile_account_id, provider, email_address, status, daily_email_limit, min_interval_seconds, max_interval_seconds) values ($1,$2,'google','me@work.com','running',2,60,60) returning id",
        [ws, `acc_mail_${n++}`],
      )
    ).rows[0].id;
    await pool.query("update campaigns set email_account_id = $1 where id = $2", [mailbox, campaign]);
  });

  it("claims, counts against the mailbox and never touches LinkedIn quotas", async () => {
    const r = await claim(await job());
    expect(r.ok).toBe(true);
    expect((await pool.query("select emails from email_daily_usage where email_account_id = $1", [mailbox])).rows[0].emails).toBe(1);
    expect((await pool.query("select count(*)::int as c from account_daily_usage where account_id = $1", [account])).rows[0].c).toBe(0);
  });

  it("paces sends per mailbox and enforces the daily ceiling", async () => {
    expect((await claim(await job())).ok).toBe(true);
    expect((await claim(await job())).reason).toBe("pacing");
    expect((await claim(await job(), "2026-12-02T10:02:00Z")).ok).toBe(true);
    const third = await claim(await job(), "2026-12-02T10:04:00Z");
    expect(third.reason).toBe("daily_email_limit");
    expect(new Date(third.retry_at).toISOString()).toBe("2026-12-03T00:00:00.000Z");
  });

  it("only sends inside the campaign window", async () => {
    const r = await claim(await job(), "2026-12-02T20:00:00Z");
    expect(r.reason).toBe("outside_working_hours");
    expect(new Date(r.retry_at).toISOString()).toBe("2026-12-03T09:00:00.000Z");
  });

  it("holds jobs while the mailbox is paused or disconnected, and drops them once removed", async () => {
    await pool.query("update email_accounts set is_paused = true where id = $1", [mailbox]);
    expect((await claim(await job())).reason).toBe("email_account_unavailable");
    await pool.query("update email_accounts set is_paused = false, status = 'disconnected' where id = $1", [mailbox]);
    expect((await claim(await job())).reason).toBe("email_account_unavailable");
    await pool.query("update email_accounts set deleted_at = now() where id = $1", [mailbox]);
    const r = await claim(await job());
    expect(r).toMatchObject({ reason: "email_account_removed", final: true });
  });

  it("respects the workspace emergency stop", async () => {
    await pool.query("update workspace_settings set emergency_stop = true where workspace_id = $1", [ws]);
    expect((await claim(await job())).reason).toBe("emergency_stop");
    await pool.query("update workspace_settings set emergency_stop = false where workspace_id = $1", [ws]);
  });

  it("refuses jobs without a mailbox or that aren't emails", async () => {
    expect((await claim(await job({ mailbox: null }))).reason).toBe("no_email_account");
    expect((await claim(await job({ action: "message" }))).reason).toBe("no_email_account");
  });

  it("can't point a job at another workspace's mailbox (composite FK)", async () => {
    const foreign = (await pool.query("insert into email_accounts (workspace_id, unipile_account_id, provider, status) values ($1, $2, 'google', 'running') returning id", [otherWs, `acc_f_${n++}`])).rows[0].id;
    await expect(job({ mailbox: foreign })).rejects.toThrow(/foreign key/);
  });

  it("hides mailboxes from other workspaces (RLS)", async () => {
    const rows = await asUser(pool, viewer, (c) => c.query("select id from email_accounts where workspace_id = $1", [ws]));
    expect(rows.rowCount).toBe(0);
  });

  it("accepts email timeline events in the Unibox", async () => {
    const conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'ACo1') returning id", [ws, account])).rows[0].id;
    for (const kind of ["email_sent", "email_received", "email_bounced"]) {
      await pool.query("insert into inbox_events (workspace_id, conversation_id, kind) values ($1,$2,$3)", [ws, conv, kind]);
    }
  });
});
