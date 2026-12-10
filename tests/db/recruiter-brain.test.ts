import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("RecruiterBrain schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, account: string, prospect: string, campaign: string, cp: string, step: string, member: string, outsider: string;

  beforeAll(async () => {
    db = await createTestDatabase("smart");
    pool = db.pool;
    member = await createUser(pool, "m@x.com");
    ws = (await asUser(pool, member, (c) => c.query("select create_company('S') as r"))).rows[0].r.workspace_id;
    outsider = await createUser(pool, "o@y.com");
    await asUser(pool, outsider, (c) => c.query("select create_company('O') as r"));
    account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_s','running') returning id", [ws])).rows[0].id;
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'u','u') returning id", [ws])).rows[0].id;
    campaign = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'C') returning id", [ws])).rows[0].id;
    cp = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id) values ($1,$2,$3,$4) returning id", [ws, campaign, prospect, account])).rows[0].id;
    step = (await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, body, ai_mode) values ($1,$2,0,'message','Pitch if the timing fits','smart') returning id", [ws, campaign])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  const decide = async (play: string, segment = { tenure: "under_6m", seniority: "senior" }) => {
    const d = (await pool.query(
      "insert into outreach_decisions (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, account_id, play, reason, segment) values ($1,$2,$3,$4,$5,$6,$7,'why',$8) returning id",
      [ws, campaign, cp, step, prospect, account, play, segment],
    )).rows[0].id as string;
    return d;
  };
  const sendDraft = async (decision: string, play: string, sentAt: string) => {
    const job = (await pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key, status, completed_at) values ($1,$2,'message',$3,'succeeded',$4) returning id", [ws, account, `k-${decision}`, sentAt])).rows[0].id;
    const draft = (await pool.query(
      "insert into ai_drafts (workspace_id, source, channel, action, account_id, prospect_id, campaign_id, campaign_prospect_id, step_id, body, ai_body, model, status, job_id, decision_id, play) values ($1,'step','linkedin','message',$2,$3,$4,$5,$6,'Congrats on the move','x','m','sent',$7,$8,$9) returning id",
      [ws, account, prospect, campaign, cp, step, job, decision, play],
    )).rows[0].id;
    await pool.query("update outreach_decisions set draft_id = $1 where id = $2", [draft, decision]);
  };

  it("smart is a valid AI mode; plays are checked", async () => {
    await expect(pool.query("update campaign_steps set ai_mode = 'auto' where id = $1", [step])).rejects.toThrow(/check/);
    await expect(decide("spam")).rejects.toThrow(/check/);
  });

  it("outcomes: a sent play and the first real reply within 30 days", async () => {
    const d = await decide("check_in");
    await sendDraft(d, "check_in", "2026-11-01T10:00:00Z");
    await pool.query("insert into reply_classifications (workspace_id, prospect_id, channel, intent, model, created_at) values ($1,$2,'linkedin','out_of_office','m','2026-11-01T11:00:00Z')", [ws, prospect]);
    await pool.query("insert into reply_classifications (workspace_id, prospect_id, channel, intent, model, created_at) values ($1,$2,'linkedin','interested','m','2026-11-03T09:00:00Z')", [ws, prospect]);
    await pool.query("insert into reply_classifications (workspace_id, prospect_id, channel, intent, model, created_at) values ($1,$2,'linkedin','not_interested','m','2026-12-20T09:00:00Z')", [ws, prospect]);
    await decide("wait"); // no message: not an outcome row
    const rows = (await asUser(pool, member, (c) => c.query("select play, sent_at, reply_intent, message, segment from outreach_play_outcomes"))).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ play: "check_in", reply_intent: "interested", message: "Congrats on the move", segment: { tenure: "under_6m", seniority: "senior" } });
    expect((await asUser(pool, outsider, (c) => c.query("select 1 from outreach_play_outcomes"))).rowCount).toBe(0);
  });

  it("profiles and signals: members read, nobody writes, one signal per event", async () => {
    await pool.query("insert into prospect_profiles (workspace_id, prospect_id, source, positions) values ($1,$2,'harvest','[{\"company\":\"Mithril\"}]')", [ws, prospect]);
    await expect(pool.query("insert into prospect_profiles (workspace_id, prospect_id, source) values ($1,$2,'harvest')", [ws, prospect])).rejects.toThrow(/duplicate/);
    const sig = "insert into prospect_signals (workspace_id, prospect_id, kind, dedupe_key) values ($1,$2,'job_change','newco')";
    await pool.query(sig, [ws, prospect]);
    await expect(pool.query(sig, [ws, prospect])).rejects.toThrow(/duplicate/);
    expect((await asUser(pool, member, (c) => c.query("select 1 from prospect_profiles"))).rowCount).toBe(1);
    expect((await asUser(pool, member, (c) => c.query("select 1 from outreach_decisions"))).rowCount).toBeGreaterThan(0);
    await expect(asUser(pool, member, (c) => c.query("update prospect_profiles set headline = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, member, (c) => c.query("update outreach_decisions set play = 'skip'"))).rejects.toThrow(/permission denied/);
    expect((await asUser(pool, outsider, (c) => c.query("select 1 from prospect_signals"))).rowCount).toBe(0);
    expect((await asUser(pool, outsider, (c) => c.query("select 1 from prospect_profiles"))).rowCount).toBe(0);
  });

  it("the migration can run twice", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    await pool.query(readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261227000001_smart_outreach.sql"), "utf8"));
    await pool.query(readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261228000001_handoff_ai_check.sql"), "utf8"));
    await pool.query(readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261229000001_company_briefs.sql"), "utf8"));
    await pool.query(readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261230000001_relationship_owner.sql"), "utf8"));
  });

  it("relationship owner: the step remembers it, and a kept-warm lead's decision is routed", async () => {
    const owner = (await pool.query("insert into campaigns (workspace_id, name) values ($1, 'Andy intro') returning id", [ws])).rows[0].id;
    const st = (await pool.query(
      "insert into campaign_steps (workspace_id, campaign_id, position, track, action, subject, body, ai_mode, owner_campaign_id) values ($1,$2,7,'accepted','handoff','FOXAIM',$3::text,'smart',$3::uuid) returning id, owner_campaign_id",
      [ws, campaign, owner],
    )).rows[0];
    expect(st.owner_campaign_id).toBe(owner);
    await pool.query(
      "insert into outreach_decisions (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, play, reason, status) values ($1,$2,$3,$4,$5,'check_in','Two months in','routed')",
      [ws, campaign, cp, st.id, prospect],
    );
    await expect(pool.query("insert into outreach_decisions (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, play, status) values ($1,$2,$3,$4,$5,'wait','lost')", [ws, campaign, cp, st.id, prospect])).rejects.toThrow(/check/);
  });

  it("company briefs: anyone signed in reads them, only the server writes; company news is a signal", async () => {
    await pool.query("insert into company_briefs (company_key, name, via, brief) values ('93593729', 'Checksum', 'web', '{\"name\":\"Checksum\"}')");
    expect((await asUser(pool, outsider, (c) => c.query("select name from company_briefs"))).rows).toEqual([{ name: "Checksum" }]);
    await expect(asUser(pool, member, (c) => c.query("update company_briefs set name = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(pool.query("insert into company_briefs (company_key, name, via) values ('k', 'n', 'rumor')")).rejects.toThrow(/check/);
    await pool.query("insert into prospect_signals (workspace_id, prospect_id, kind, dedupe_key) values ($1,$2,'company_news','2026-11-20:layoffs:x')", [ws, prospect]);
    await pool.query("update outreach_decisions set company = '{\"name\":\"Checksum\"}' where workspace_id = $1", [ws]);
  });

  it("hand-off checks: guidance on the step, a handed_off decision linked from its hand-off", async () => {
    const h = (await pool.query(
      "insert into campaign_steps (workspace_id, campaign_id, position, track, action, subject, body, ai_mode, ai_instructions) values ($1,$2,1,'accepted','handoff','FOXAIM',$3,'smart','Hand off anyone open to a move') returning id",
      [ws, campaign, String(campaign)],
    )).rows[0].id;
    await expect(pool.query("update campaign_steps set ai_instructions = repeat('x', 4001) where id = $1", [h])).rejects.toThrow(/ai_instructions_len/);
    const d = (await pool.query(
      "insert into outreach_decisions (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, account_id, play, reason, status) values ($1,$2,$3,$4,$5,$6,'pitch','2 years in role','handed_off') returning id",
      [ws, campaign, cp, h, prospect, account],
    )).rows[0].id;
    const ho = (await pool.query(
      "insert into handoffs (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, account_id, provider, target_campaign_id, key_env, profile_url, decision_id) values ($1,$2,$3,$4,$5,$6,'foxaim',$8,'FOXAIM','u',$7) returning id",
      [ws, campaign, cp, h, prospect, account, d, String(campaign)],
    )).rows[0].id;
    await pool.query("delete from outreach_decisions where id = $1", [d]);
    expect((await pool.query("select decision_id from handoffs where id = $1", [ho])).rows[0].decision_id).toBeNull();
  });
  it("reply plans: two actions per reply, checked, readable by the workspace only", async () => {
    const conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id, prospect_id, campaign_id) values ($1,$2,'ACoRB',$3,$4) returning id", [ws, account, prospect, campaign])).rows[0].id;
    const plan = (await pool.query(
      "insert into reply_plans (workspace_id, conversation_id, prospect_id, account_id, campaign_id, trigger, now_play, reason, next_play, next_at, next_reason, status) values ($1,$2,$3,$4,$5,'reply','check_in','Happy in role',  'check_in', now() + interval '180 days', 'Check in near the 2-year mark', 'scheduled') returning id",
      [ws, conv, prospect, account, campaign],
    )).rows[0].id;
    await pool.query("insert into ai_drafts (workspace_id, source, channel, action, account_id, conversation_id, prospect_id, body, ai_body, model, play, reply_plan_id) values ($1,'reply','linkedin','manual_message',$2,$3,$4,'Thanks!','Thanks!','m','check_in',$5)", [ws, account, conv, prospect, plan]);
    await pool.query("insert into inbox_events (workspace_id, conversation_id, kind, detail) values ($1,$2,'recruiter_brain','{}')", [ws, conv]);
    // A future action needs both a play and a date; plays and statuses are checked.
    await expect(pool.query("insert into reply_plans (workspace_id, conversation_id, prospect_id, trigger, now_play, next_play) values ($1,$2,$3,'reply','none','pitch')", [ws, conv, prospect])).rejects.toThrow(/check/);
    await expect(pool.query("insert into reply_plans (workspace_id, conversation_id, prospect_id, trigger, now_play) values ($1,$2,$3,'reply','wait')", [ws, conv, prospect])).rejects.toThrow(/check/);
    const seen = async (user: string) => (await asUser(pool, user, (c) => c.query("select id from reply_plans"))).rows.length;
    expect(await seen(member)).toBe(1);
    expect(await seen(outsider)).toBe(0);
    await expect(asUser(pool, member, (c) => c.query("update reply_plans set status = 'cancelled'"))).rejects.toThrow(/permission/);
  });
});
