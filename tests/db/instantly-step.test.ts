import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

const IC = "5cb191ff-0875-4a3f-95e8-464e9a19c6fc";

describe.skipIf(!dbEnabled)("Add to Instantly step schema", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let ws: string;
  let campaign: string;
  let prospect: string;
  let cp: string;

  beforeAll(async () => {
    db = await createTestDatabase("instantly_step");
    pool = db.pool;
    const u = await createUser(pool, "i@x.com");
    ws = (await asUser(pool, u, (c) => c.query("select create_company('I') as r"))).rows[0].r.workspace_id;
    campaign = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'SWE') returning id", [ws])).rows[0].id;
    prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, email) values ($1,'u','u','jane@acme.com') returning id", [ws])).rows[0].id;
    cp = (await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id) values ($1,$2,$3) returning id", [ws, campaign, prospect])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  const insertHandoff = (provider: string, keyEnv: string, stepId: string | null = null) =>
    pool.query(
      "insert into handoffs (workspace_id, campaign_id, campaign_prospect_id, step_id, prospect_id, provider, target_campaign_id, key_env, profile_url, email) values ($1,$2,$3,$4,$5,$6,$7,$8,'u','jane@acme.com') returning *",
      [ws, campaign, cp, stepId, prospect, provider, IC, keyEnv],
    );

  it("stores an instantly step on the not-accepted track", async () => {
    const s = (await pool.query("insert into campaign_steps (workspace_id, campaign_id, position, action, body, subject, track) values ($1,$2,0,'instantly',$3,'INSTANTLY_HEALTHLEAP_API_KEY','not_accepted') returning *", [ws, campaign, IC])).rows[0];
    expect(s.action).toBe("instantly");
    const h = (await insertHandoff("instantly", "INSTANTLY_HEALTHLEAP_API_KEY", s.id)).rows[0];
    expect(h).toMatchObject({ provider: "instantly", status: "pending", email: "jane@acme.com" });
  });

  it("only allows each provider's own key variables", async () => {
    await expect(insertHandoff("instantly", "HEALTHLEAP_AIMFOX_API_KEY")).rejects.toThrow(/handoffs_key_env_check/);
    await expect(insertHandoff("aimfox", "INSTANTLY_HEALTHLEAP_API_KEY")).rejects.toThrow(/handoffs_key_env_check/);
    await expect(insertHandoff("instantly", "OPENAI_API_KEY")).rejects.toThrow(/handoffs_key_env_check/);
    await expect(insertHandoff("other", "INSTANTLY_API_KEY")).rejects.toThrow(/handoffs_(provider|key_env)_check/);
    expect((await insertHandoff("aimfox", "HEALTHLEAP_AIMFOX_API_KEY")).rows[0].provider).toBe("aimfox");
  });
});
