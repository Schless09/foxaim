import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("contact cooldown (one person, one sender account at a time)", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, campaign: string;
  // Wednesday 2026-12-02 10:00 UTC: inside the default Mon-Fri 09:00-17:30 window.
  const NOW = "2026-12-02T10:00:00Z";
  let n = 0;

  const account = async (name: string) => {
    const id = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,$2,'running',$3) returning id", [ws, `acc_${n++}`, name])).rows[0].id as string;
    await pool.query("update account_settings set min_interval_seconds = 60, max_interval_seconds = 60, cooldown_after_actions = 0 where account_id = $1", [id]);
    return id;
  };
  const prospect = async () => {
    const url = `p${n++}`;
    return (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,$2,$2) returning id", [ws, url])).rows[0].id as string;
  };
  const enroll = async (p: string, acc: string) =>
    (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'in_progress') on conflict (campaign_id, prospect_id) do update set assigned_account_id = excluded.assigned_account_id returning id", [ws, campaign, p, acc])).rows[0].id as string;
  const job = async (acc: string, p: string, opts: { action?: string; cp?: string | null; owner?: boolean; status?: string; claimedAt?: string } = {}) =>
    (await pool.query(
      "insert into sending_jobs (workspace_id, account_id, action, idempotency_key, prospect_id, campaign_id, campaign_prospect_id, is_owner_request, status, claimed_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id",
      [ws, acc, opts.action ?? "connection_request", `k${n++}`, p, campaign, opts.cp ?? null, opts.owner ?? false, opts.status ?? "scheduled", opts.claimedAt ?? null],
    )).rows[0].id as string;
  const claim = async (id: string, now = NOW) => (await pool.query("select engine_claim_job($1, $2) as r", [id, now])).rows[0].r;

  beforeAll(async () => {
    db = await createTestDatabase("cooldown");
    pool = db.pool;
    const u = await createUser(pool, "c@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('C') as r"))).rows[0].r.workspace_id;
    await pool.query("update workspace_settings set test_mode = false where workspace_id = $1", [ws]);
    campaign = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Juniors','active') returning id", [ws])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  it("defaults to 15 days and can't be set above 45", async () => {
    expect((await pool.query("select contact_cooldown_days from workspace_settings where workspace_id = $1", [ws])).rows[0].contact_cooldown_days).toBe(15);
    await expect(pool.query("update workspace_settings set contact_cooldown_days = 46 where workspace_id = $1", [ws])).rejects.toThrow(/check/);
  });

  it("blocks a second junior account and skips the enrollment with the reason", async () => {
    const amy = await account("Amy Junior");
    const ben = await account("Ben Junior");
    const p = await prospect();
    await job(amy, p, { status: "succeeded", claimedAt: "2026-11-20T10:00:00Z" });
    const cp = await enroll(p, ben);
    const id = await job(ben, p, { cp });
    const r = await claim(id);
    expect(r).toMatchObject({ ok: false, reason: "recently_contacted", final: true, contacted_by: "Amy Junior" });
    expect((await pool.query("select status from sending_jobs where id = $1", [id])).rows[0].status).toBe("cancelled");
    expect((await pool.query("select status, last_error from campaign_prospects where id = $1", [cp])).rows[0]).toEqual({ status: "skipped", last_error: "Already contacted by Amy Junior in the last 15 days" });
  });

  it("allows the same account's follow-ups, relationship-owner requests and profile visits", async () => {
    const amy = await account("Amy");
    const drew = await account("Drew");
    const visitor = await account("Visitor");
    const p = await prospect();
    await job(amy, p, { status: "succeeded", claimedAt: "2026-12-01T10:00:00Z" });
    expect((await claim(await job(amy, p, { action: "message" }))).ok).toBe(true);
    expect((await claim(await job(drew, p, { owner: true }))).ok).toBe(true);
    expect((await claim(await job(visitor, p, { action: "profile_visit" }))).ok).toBe(true);
  });

  it("counts messages sent from the LinkedIn app, not just Foxaim's own sends", async () => {
    const amy = await account("Amy App");
    const ben = await account("Ben");
    const p = await prospect();
    const conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id, prospect_id) values ($1,$2,'ACoApp',$3) returning id", [ws, amy, p])).rows[0].id;
    await pool.query("insert into messages (workspace_id, conversation_id, account_id, direction, body, sent_at) values ($1,$2,$3,'outbound','Hi from my phone','2026-11-30T09:00:00Z')", [ws, conv, amy]);
    expect((await claim(await job(ben, p))).reason).toBe("recently_contacted");
  });

  it("allows contact once the cooldown has passed, and is off at 0 days", async () => {
    const amy = await account("Amy Old");
    const ben = await account("Ben Old");
    const p = await prospect();
    await job(amy, p, { status: "succeeded", claimedAt: "2026-10-01T10:00:00Z" }); // 62 days earlier
    expect((await claim(await job(ben, p))).ok).toBe(true);

    const q = await prospect();
    const cat = await account("Cat");
    const dan = await account("Dan");
    await job(cat, q, { status: "succeeded", claimedAt: "2026-12-01T10:00:00Z" });
    await pool.query("update workspace_settings set contact_cooldown_days = 0 where workspace_id = $1", [ws]);
    try {
      expect((await claim(await job(dan, q))).ok).toBe(true);
    } finally {
      await pool.query("update workspace_settings set contact_cooldown_days = 15 where workspace_id = $1", [ws]);
    }
  });

  it("lets an enrollment created by an approved hand-off through", async () => {
    const sdr = await account("Sam SDR");
    const manager = await account("Nina Manager");
    const p = await prospect();
    const source = await enroll(p, sdr);
    await job(sdr, p, { status: "succeeded", claimedAt: "2026-12-01T10:00:00Z", cp: source });
    const target = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Hiring manager','active') returning id", [ws])).rows[0].id;
    const handoff = (await pool.query(
      "insert into handoffs (workspace_id, campaign_id, campaign_prospect_id, prospect_id, account_id, provider, source, target_campaign_id, key_env, profile_url, status) values ($1,$2,$3,$4,$5,'foxaim','manual',$6,'FOXAIM','p','sent') returning id",
      [ws, campaign, source, p, sdr, target],
    )).rows[0].id;
    const moved = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status, handoff_id) values ($1,$2,$3,$4,'pending',$5) returning id", [ws, target, p, manager, handoff])).rows[0].id;
    expect((await claim(await job(manager, p, { cp: moved }))).ok).toBe(true);
    // The same person in an ordinary enrollment is still blocked.
    const other = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Other','active') returning id", [ws])).rows[0].id;
    const plain = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id, status) values ($1,$2,$3,$4,'pending') returning id", [ws, other, p, manager])).rows[0].id;
    expect((await claim(await job(manager, p, { cp: plain }))).reason).toBe("recently_contacted");
  });

  it("allows only FoxAim targets for manual hand-offs, one open move per target", async () => {
    const sdr = await account("Sid");
    const p = await prospect();
    const cp = await enroll(p, sdr);
    const target = (await pool.query("insert into campaigns (workspace_id, name, status) values ($1,'Target','active') returning id", [ws])).rows[0].id;
    const insert = (provider: string, keyEnv: string) =>
      pool.query("insert into handoffs (workspace_id, campaign_id, campaign_prospect_id, prospect_id, provider, source, target_campaign_id, key_env, profile_url) values ($1,$2,$3,$4,$5,'manual',$6,$7,'p')", [ws, campaign, cp, p, provider, target, keyEnv]);
    await expect(insert("aimfox", "AIMFOX_API_KEY")).rejects.toThrow(/handoffs_manual_foxaim_check/);
    await insert("foxaim", "FOXAIM");
    await expect(insert("foxaim", "FOXAIM")).rejects.toThrow(/handoffs_manual_open_idx/);
  });

  it("lets only one of several accounts through when they claim the same person at once", async () => {
    const p = await prospect();
    const accounts = await Promise.all(Array.from({ length: 6 }, (_, i) => account(`Racer ${i}`)));
    const ids = await Promise.all(accounts.map((a) => job(a, p)));
    const results = await Promise.all(ids.map((id) => claim(id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.reason === "recently_contacted")).toHaveLength(5);
  });
});
