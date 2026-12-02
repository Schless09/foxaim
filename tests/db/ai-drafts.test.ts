import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("AI drafts schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string, account: string, prospect: string, campaign: string, cp: string, step: string, conv: string, member: string, outsider: string;

  beforeAll(async () => {
    db = await createTestDatabase("drafts");
    pool = db.pool;
    member = await createUser(pool, "m@x.com");
    ws = (await asUser(pool, member, (c) => c.query("select create_company('D') as r"))).rows[0].r.workspace_id;
    outsider = await createUser(pool, "o@y.com");
    await asUser(pool, outsider, (c) => c.query("select create_company('O') as r"));
    account = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_d','running') returning id", [ws])).rows[0].id;
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'u','u') returning id", [ws])).rows[0].id;
    campaign = (await pool.query("insert into campaigns (workspace_id, name, ai_brief) values ($1,'C','Angle: speed') returning id", [ws])).rows[0].id;
    cp = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id) values ($1,$2,$3,$4) returning id", [ws, campaign, prospect, account])).rows[0].id;
    step = (await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, body, ai_mode) values ($1,$2,0,'message','Offer a call','review') returning id", [ws, campaign])).rows[0].id;
    conv = (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'ACo1') returning id", [ws, account])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  const stepDraft = (status = "pending") =>
    pool.query(
      "insert into ai_drafts (workspace_id, source, channel, action, account_id, prospect_id, campaign_id, campaign_prospect_id, step_id, body, ai_body, model, status) values ($1,'step','linkedin','message',$2,$3,$4,$5,$6,'hi','hi','m',$7) returning id",
      [ws, account, prospect, campaign, cp, step, status],
    );

  it("allows one pending draft per prospect and step", async () => {
    await stepDraft();
    await expect(stepDraft()).rejects.toThrow(/duplicate/);
    await stepDraft("discarded"); // history is kept
  });

  it("allows one pending reply suggestion per conversation", async () => {
    const ins = "insert into ai_drafts (workspace_id, source, channel, action, account_id, prospect_id, conversation_id, body, ai_body, model) values ($1,'reply','linkedin','manual_message',$2,$3,$4,'hi','hi','m')";
    await pool.query(ins, [ws, account, prospect, conv]);
    await expect(pool.query(ins, [ws, account, prospect, conv])).rejects.toThrow(/duplicate/);
  });

  it("keeps AI modes, knowledge and brief within bounds", async () => {
    await expect(pool.query("update campaign_steps set ai_mode = 'yolo' where id = $1", [step])).rejects.toThrow(/check/);
    // AI-written steps are always reviewed: there is no automatic mode.
    await expect(pool.query("update campaign_steps set ai_mode = 'auto' where id = $1", [step])).rejects.toThrow(/check/);
    await pool.query("update campaigns set ai_brief = repeat('x', 20000) where id = $1", [campaign]);
    await expect(pool.query("update campaigns set ai_brief = repeat('x', 20001) where id = $1", [campaign])).rejects.toThrow(/check/);
    await pool.query("update campaigns set ai_brief = 'Angle: speed' where id = $1", [campaign]);
    await pool.query("update workspace_settings set ai_knowledge = 'About us' where workspace_id = $1", [ws]);
    await expect(pool.query("update workspace_settings set ai_knowledge = repeat('x', 20001) where workspace_id = $1", [ws])).rejects.toThrow(/check/);
    expect((await pool.query("select ai_brief from campaigns where id = $1", [campaign])).rows[0].ai_brief).toBe("Angle: speed");
  });

  it("members read drafts; nobody writes them directly; other workspaces see nothing", async () => {
    expect((await asUser(pool, member, (c) => c.query("select id from ai_drafts"))).rowCount).toBeGreaterThan(0);
    await expect(asUser(pool, member, (c) => c.query("update ai_drafts set status = 'approved'"))).rejects.toThrow(/permission denied/);
    expect((await asUser(pool, outsider, (c) => c.query("select id from ai_drafts"))).rowCount).toBe(0);
  });
});
