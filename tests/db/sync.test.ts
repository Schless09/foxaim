import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("sync & cancellation invariants", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, account: string, campaign: string, prospect: string, cp: string, conv: string;

  beforeAll(async () => {
    db = await createTestDatabase("sync");
    pool = db.pool;
    const u = await createUser(pool, "s@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('S') as r"))).rows[0].r.workspace_id;
    account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_s','running') returning id", [ws])).rows[0].id;
    campaign = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'C','active') returning id", [ws])).rows[0].id;
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'u','u') returning id", [ws])).rows[0].id;
    cp = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'in_progress') returning id", [ws, campaign, prospect, account])).rows[0].id;
    conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'ACoX') returning id", [ws, account])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  it("cancelling account jobs makes prospects due again so the same job can be revived", async () => {
    await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key, campaign_id, campaign_prospect_id, rendered_message) values ($1,$2,'message','cp:x:step:y',$3,$4,'Hello Ana')", [ws, account, campaign, cp]);
    const n = (await pool.query("select engine_cancel_account_jobs($1, 'account_disconnected') as n", [account])).rows[0].n;
    expect(n).toBe(1);
    const row = (await pool.query("select next_action_at from campaign_prospects where id = $1", [cp])).rows[0];
    expect(row.next_action_at).not.toBeNull();
    const job = (await pool.query("select status, rendered_message from sending_jobs where idempotency_key = 'cp:x:step:y'")).rows[0];
    expect(job).toEqual({ status: "cancelled", rendered_message: "Hello Ana" });
  });

  it("manual replies are never cancelled by campaign cancellation", async () => {
    await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'manual_message','manual:1')", [ws, account]);
    await pool.query("select engine_cancel_jobs(null, $1, 'campaign_paused')", [campaign]);
    await pool.query("select engine_cancel_account_jobs($1, 'x')", [account]);
    expect((await pool.query("select status from sending_jobs where idempotency_key = 'manual:1'")).rows[0].status).toBe("scheduled");
  });

  it("deduplicates webhook events, messages and connection events", async () => {
    await pool.query("insert into webhook_events (dedupe_key, event_type, payload) values ('unipile:evt_1','message.new','{}')");
    await expect(pool.query("insert into webhook_events (dedupe_key, event_type, payload) values ('unipile:evt_1','message.new','{}')")).rejects.toThrow(/duplicate/);

    const ins = "insert into messages (workspace_id, conversation_id, account_id, unipile_message_id, direction, body, sent_at) values ($1,$2,$3,$4,'inbound','hi',now())";
    await pool.query(ins, [ws, conv, account, "msg_1"]);
    await expect(pool.query(ins, [ws, conv, account, "msg_1"])).rejects.toThrow(/duplicate/);
    // messages stored before Unipile returned an id don't collide with each other
    await pool.query(ins, [ws, conv, account, null]);
    await pool.query(ins, [ws, conv, account, null]);

    const ce = "insert into connection_events (workspace_id, account_id, provider_id, source) values ($1,$2,'ACoX',$3) on conflict (account_id, provider_id) do nothing returning id";
    expect((await pool.query(ce, [ws, account, "webhook_relation"])).rowCount).toBe(1);
    expect((await pool.query(ce, [ws, account, "reconcile_relations"])).rowCount).toBe(0);
  });

  it("an account can belong to only one workspace", async () => {
    const u2 = await createUser(pool, "t@x.com");
    const ws2 = (await asUser(pool, u2, (c) => c.query("select create_company('T') as r"))).rows[0].r.workspace_id;
    await expect(pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_s')", [ws2])).rejects.toThrow(/duplicate/);
  });

  it("the primary sender must be one of the workspace's accounts and clears when it is deleted", async () => {
    const a = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_primary') returning id", [ws])).rows[0].id;
    await pool.query("update workspace_settings set primary_sender_account_id = $1 where workspace_id = $2", [a, ws]);
    const u3 = await createUser(pool, "p@x.com");
    const ws3 = (await asUser(pool, u3, (c) => c.query("select create_company('P') as r"))).rows[0].r.workspace_id;
    await expect(pool.query("update workspace_settings set primary_sender_account_id = $1 where workspace_id = $2", [a, ws3])).rejects.toThrow(/foreign key/);
    await pool.query("delete from linkedin_accounts where id = $1", [a]);
    expect((await pool.query("select primary_sender_account_id from workspace_settings where workspace_id = $1", [ws])).rows[0].primary_sender_account_id).toBeNull();
  });

  it("network_people maps each person to every teammate and their FoxAim status, within the workspace", async () => {
    const a2 = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_net2','running') returning id", [ws])).rows[0].id;
    const rel = "insert into linkedin_relations (account_id, workspace_id, provider_id, public_identifier, display_name, headline, connected_at) values ($1,$2,$3,$4,$5,$6,$7)";
    await pool.query(rel, [account, ws, "ACoNet1", "net-one", "Net One", "VP Sales at Acme", "2024-01-01"]);
    await pool.query(rel, [a2, ws, "ACoNet1", "net-one", "Net One", "VP Sales at Acme", "2025-06-01"]);
    await pool.query(rel, [a2, ws, "ACoNet2", "net-two", "Net Two", "CTO at Beta", "2026-11-01"]);
    await pool.query(rel, [account, ws, "ACoNet3", "net-three", "Net Three", "Founder", null]);
    // Net One is a prospect in a campaign; Net Two has a conversation.
    const p1 = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, public_identifier) values ($1,'n1','n1','net-one') returning id", [ws])).rows[0].id;
    await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id) values ($1,$2,$3)", [ws, campaign, p1]);
    await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'ACoNet2')", [ws, a2]);

    const rows = (await pool.query("select provider_id, teammate_count, account_ids, is_prospect, in_campaign, has_conversation, first_connected_at, sort_name from network_people where workspace_id = $1 and provider_id like 'ACoNet%' order by provider_id", [ws])).rows;
    expect(rows.map((r) => [r.provider_id, r.teammate_count, r.is_prospect, r.in_campaign, r.has_conversation])).toEqual([
      ["ACoNet1", 2, true, true, false],
      ["ACoNet2", 1, false, false, true],
      ["ACoNet3", 1, false, false, false],
    ]);
    expect(rows[0].account_ids).toEqual([account, a2]);
    expect(rows[0].first_connected_at.toISOString().slice(0, 10)).toBe("2024-01-01");
    expect(rows[2].first_connected_at).not.toBeNull(); // falls back to first_seen_at
    expect(rows[0].sort_name).toBe("Net One");

    // Members see their own workspace's network through RLS, and nobody else's.
    const member = await createUser(pool, "net@x.com");
    const other = (await asUser(pool, member, (c) => c.query("select create_company('Other') as r"))).rows[0].r.workspace_id;
    const seen = await asUser(pool, member, (c) => c.query("select count(*)::int as n from network_people where provider_id like 'ACoNet%'"));
    expect(seen.rows[0].n).toBe(0);
    await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_net_other')", [other]);
    const owner = (await pool.query("select user_id from workspace_members where workspace_id = $1 limit 1", [ws])).rows[0].user_id;
    const mine = await asUser(pool, owner, (c) => c.query("select count(*)::int as n from network_people where provider_id like 'ACoNet%'"));
    expect(mine.rows[0].n).toBe(3);
  });

  it("hand-off ends the prospect's active enrollments in every campaign and cancels their scheduled jobs", async () => {
    const p = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'h','h') returning id", [ws])).rows[0].id;
    const acc2 = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_h2','running') returning id", [ws])).rows[0].id;
    const c2 = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'C2','active') returning id", [ws])).rows[0].id;
    const c3 = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'C3','active') returning id", [ws])).rows[0].id;
    const enroll = "insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status, next_action_at) values ($1,$2,$3,$4,$5, now()) returning id";
    const waiting = (await pool.query(enroll, [ws, campaign, p, account, "waiting_connection"])).rows[0].id;
    const otherSender = (await pool.query(enroll, [ws, c2, p, acc2, "in_progress"])).rows[0].id;
    const replied = (await pool.query(enroll, [ws, c3, p, account, "replied"])).rows[0].id;
    const job = "insert into sending_jobs (workspace_id, account_id, action, idempotency_key, campaign_id, campaign_prospect_id, rendered_message, status) values ($1,$2,'message',$3,$4,$5,'Following up','scheduled')";
    await pool.query(job, [ws, acc2, "cp:h:1", c2, otherSender]);
    await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key, conversation_id, rendered_message) values ($1,$2,'manual_message','manual:h',$3,'Hi')", [ws, account, conv]);

    expect((await pool.query("select engine_hand_off($1, $2) as n", [ws, p])).rows[0].n).toBe(2);

    const rows = (await pool.query("select id, status, next_action_at, handed_off_at from campaign_prospects where prospect_id = $1", [p])).rows;
    const by = new Map(rows.map((r) => [r.id, r]));
    for (const id of [waiting, otherSender]) {
      expect(by.get(id).status).toBe("handed_off");
      expect(by.get(id).next_action_at).toBeNull();
      expect(by.get(id).handed_off_at).not.toBeNull();
    }
    expect(by.get(replied).status).toBe("replied"); // already finished: left alone
    expect((await pool.query("select status, last_error from sending_jobs where idempotency_key = 'cp:h:1'")).rows[0]).toEqual({ status: "cancelled", last_error: "handed_off" });
    expect((await pool.query("select status from sending_jobs where idempotency_key = 'manual:h'")).rows[0].status).toBe("scheduled");

    // Idempotent, and the cancelled job is never revived by the scheduler's revive path
    // (it only revives jobs for pending/in_progress enrollments).
    expect((await pool.query("select engine_hand_off($1, $2) as n", [ws, p])).rows[0].n).toBe(0);
  });

  it("hand-off ignores enrollments created after the message was sent", async () => {
    const p = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'h2','h2') returning id", [ws])).rows[0].id;
    const cpNew = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'pending') returning id", [ws, campaign, p, account])).rows[0].id;
    expect((await pool.query("select engine_hand_off($1, $2, now() - interval '1 day') as n", [ws, p])).rows[0].n).toBe(0);
    expect((await pool.query("select status from campaign_prospects where id = $1", [cpNew])).rows[0].status).toBe("pending");
  });

  it("hand-off stays inside the workspace and is not callable by signed-in users", async () => {
    const u3 = await createUser(pool, "h@x.com");
    const ws3 = (await asUser(pool, u3, (c) => c.query("select create_company('H') as r"))).rows[0].r.workspace_id;
    const p = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'h3','h3') returning id", [ws])).rows[0].id;
    await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'pending')", [ws, campaign, p, account]);
    expect((await pool.query("select engine_hand_off($1, $2) as n", [ws3, p])).rows[0].n).toBe(0);
    await expect(asUser(pool, u3, (c) => c.query("select engine_hand_off($1, $2)", [ws, p]))).rejects.toThrow(/permission denied/);
  });

  it("campaigns have an optional audience limited to recruiting or business development", async () => {
    const c = (await pool.query("insert into campaigns (workspace_id, name, audience) values ($1,'Aud','recruiting') returning audience", [ws])).rows[0];
    expect(c.audience).toBe("recruiting");
    expect((await pool.query("select audience from campaigns where id = $1", [campaign])).rows[0].audience).toBeNull();
    await expect(pool.query("insert into campaigns (workspace_id, name, audience) values ($1,'Bad','sales')", [ws])).rejects.toThrow(/invalid input value/);
  });

  it("owner requests survive campaign pause, completion and hand-off, but not account-level stops", async () => {
    const p = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'o1','o1') returning id", [ws])).rows[0].id;
    const owner = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_owner','running') returning id", [ws])).rows[0].id;
    const c = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Junior','completed') returning id", [ws])).rows[0].id;
    await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'in_progress')", [ws, c, p, account]);
    const ownerJob = "insert into sending_jobs (workspace_id, account_id, action, idempotency_key, campaign_id, prospect_id, is_owner_request) values ($1,$2,'connection_request',$3,$4,$5,true)";
    await pool.query(ownerJob, [ws, owner, `owner:${c}:${p}`, c, p]);
    const status = async () => (await pool.query("select status from sending_jobs where idempotency_key = $1", [`owner:${c}:${p}`])).rows[0].status;

    await pool.query("select engine_cancel_jobs(null, $1, 'campaign_completed')", [c]);
    await pool.query("select engine_cancel_jobs($1, $2, 'sender_removed')", [owner, c]);
    await pool.query("select engine_hand_off($1, $2)", [ws, p]);
    expect(await status()).toBe("scheduled");

    await pool.query("select engine_cancel_account_jobs($1, 'emergency_stop')", [owner]);
    expect(await status()).toBe("cancelled");
  });

  it("campaign owners are readable by viewers, managed by managers, and stay inside the workspace", async () => {
    const owner = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_owner2','running') returning id", [ws])).rows[0].id;
    const mgr = (await pool.query("select user_id from workspace_members where workspace_id = $1 limit 1", [ws])).rows[0].user_id;
    await asUser(pool, mgr, (cl) => cl.query("insert into campaign_owners (workspace_id, campaign_id, account_id) values ($1,$2,$3)", [ws, campaign, owner]));
    const viewer = await createUser(pool, "ov@x.com");
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'viewer')", [ws, viewer]);
    expect((await asUser(pool, viewer, (cl) => cl.query("select count(*)::int as n from campaign_owners where campaign_id = $1", [campaign]))).rows[0].n).toBe(1);
    await expect(asUser(pool, viewer, (cl) => cl.query("delete from campaign_owners where campaign_id = $1 returning 1", [campaign])).then((r) => r.rowCount)).resolves.toBe(0);

    const u4 = await createUser(pool, "ow@x.com");
    const ws4 = (await asUser(pool, u4, (cl) => cl.query("select create_company('O') as r"))).rows[0].r.workspace_id;
    expect((await asUser(pool, u4, (cl) => cl.query("select count(*)::int as n from campaign_owners"))).rows[0].n).toBe(0);
    // Another workspace's account can never be an owner here (composite foreign key).
    const foreign = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_foreign_owner') returning id", [ws4])).rows[0].id;
    await expect(pool.query("insert into campaign_owners (workspace_id, campaign_id, account_id) values ($1,$2,$3)", [ws, campaign, foreign])).rejects.toThrow(/foreign key/);
  });

  it("account settings are created automatically with the workspace timezone", async () => {
    await pool.query("update workspace_settings set default_timezone = 'Europe/Paris' where workspace_id = $1", [ws]);
    const a = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_tz') returning id", [ws])).rows[0].id;
    expect((await pool.query("select timezone, daily_invite_limit from account_settings where account_id = $1", [a])).rows[0]).toEqual({ timezone: "Europe/Paris", daily_invite_limit: 20 });
  });

  it("background profile reads count toward the daily action limit and stop when it is used up", async () => {
    const a = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_reads','running') returning id", [ws])).rows[0].id;
    await pool.query("update account_settings set daily_action_limit = 10, timezone = 'UTC' where account_id = $1", [a]);
    const now = "2026-12-07T18:00:00Z";
    const consume = async (n: number) => (await pool.query("select engine_consume_profile_reads($1, $2, $3) as n", [a, n, now])).rows[0].n;

    // Sends already used 4 of the 10 actions today.
    await pool.query("insert into account_daily_usage (account_id, workspace_id, usage_date, invites, total_actions) values ($1,$2,'2026-12-07',4,4)", [a, ws]);
    expect(await consume(0)).toBe(0);
    expect(await consume(5)).toBe(5);
    expect(await consume(8)).toBe(1); // only 1 action left
    expect(await consume(3)).toBe(0); // the day is used up
    expect((await pool.query("select invites, profile_reads, total_actions from account_daily_usage where account_id = $1 and usage_date = '2026-12-07'", [a])).rows[0]).toEqual({ invites: 4, profile_reads: 6, total_actions: 10 });

    // A send claimed after the reads used up the day is deferred, not sent.
    await pool.query("update account_settings set working_days = '{1,2,3,4,5,6,7}', window_start = '00:00', window_end = '23:59' where account_id = $1", [a]);
    const job = (await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'connection_request','reads:1') returning id", [ws, a])).rows[0].id;
    const claim = (await pool.query("select engine_claim_job($1, $2) as r", [job, now])).rows[0].r;
    expect(claim).toMatchObject({ ok: false, reason: "daily_action_limit" });

    // A removed account gets no reads.
    await pool.query("update linkedin_accounts set deleted_at = now(), status = 'removed' where id = $1", [a]);
    expect(await consume(3)).toBe(0);
  });

  it("new accounts default to 9-17 minute spacing, with warm-up off until someone switches it on", async () => {
    const a = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_new_defaults','running') returning id", [ws])).rows[0].id;
    const s = (await pool.query("select min_interval_seconds, max_interval_seconds, warmup_until from account_settings where account_id = $1", [a])).rows[0];
    expect(s).toEqual({ min_interval_seconds: 540, max_interval_seconds: 1020, warmup_until: null });
  });

  it("a warming-up account sends 8 requests a day in week one, 14 in week two, then its own limit", async () => {
    const a = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_warm','running') returning id", [ws])).rows[0].id;
    await pool.query(
      "update account_settings set timezone = 'UTC', working_days = '{1,2,3,4,5,6,7}', window_start = '00:00', window_end = '23:59', min_interval_seconds = 60, max_interval_seconds = 60, cooldown_after_actions = 0, daily_invite_limit = 20, daily_action_limit = 80, warmup_until = '2026-12-21T00:00:00Z' where account_id = $1",
      [a],
    );
    let n = 0;
    const sendDay = async (day: string) => {
      let sent = 0;
      for (let i = 0; i < 25; i++) {
        const job = (await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'connection_request',$3) returning id", [ws, a, `warm:${n++}`])).rows[0].id;
        const now = new Date(Date.parse(`${day}T01:00:00Z`) + i * 120_000).toISOString();
        const r = (await pool.query("select engine_claim_job($1, $2) as r", [job, now])).rows[0].r;
        if (r.ok) sent++;
        else expect(r.reason).toBe("daily_invite_limit");
      }
      return sent;
    };
    expect(await sendDay("2026-12-08")).toBe(8);
    expect(await sendDay("2026-12-15")).toBe(14);
    expect(await sendDay("2026-12-22")).toBe(20);

    // The account's own limit still wins when it is lower than the warm-up's.
    await pool.query("update account_settings set daily_invite_limit = 5, warmup_until = '2027-01-31T00:00:00Z' where account_id = $1", [a]);
    expect(await sendDay("2026-12-23")).toBe(5);
  });

  it("only the service role can spend profile reads", async () => {
    const owner = (await pool.query("select user_id from workspace_members where workspace_id = $1 limit 1", [ws])).rows[0].user_id;
    await expect(asUser(pool, owner, (c) => c.query("select engine_consume_profile_reads($1, 1)", [account]))).rejects.toThrow(/permission denied/);
  });
});
