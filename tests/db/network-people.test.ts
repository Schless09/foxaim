import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("network_people and company matching", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let alice: string, bob: string, ws: string, wsB: string, accA: string, accB: string;

  const person = async (pid: string) => (await pool.query("select * from network_people where workspace_id = $1 and provider_id = $2", [ws, pid])).rows[0];
  const relate = (acc: string, pid: string, extra: Record<string, unknown> = {}) => {
    const cols = ["account_id", "workspace_id", "provider_id", ...Object.keys(extra)];
    const vals = [acc, ws, pid, ...Object.values(extra)];
    return pool.query(
      `insert into linkedin_relations (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})
       on conflict (account_id, provider_id) do update set ${cols.slice(3).map((c) => `${c} = excluded.${c}`).concat("updated_at = now()").join(", ")}`,
      vals,
    );
  };

  beforeAll(async () => {
    db = await createTestDatabase("network");
    pool = db.pool;
    alice = await createUser(pool, "a@x.com");
    bob = await createUser(pool, "b@x.com");
    ws = (await asUser(pool, alice, (c) => c.query("select create_company('A') as r"))).rows[0].r.workspace_id;
    wsB = (await asUser(pool, bob, (c) => c.query("select create_company('B') as r"))).rows[0].r.workspace_id;
    accA = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,'acc_a','running','Ann') returning id", [ws])).rows[0].id;
    accB = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,'acc_b','running','Ben') returning id", [ws])).rows[0].id;
    await pool.query(`insert into market_companies (id, source, name, linkedin_url, domain, industries, hq_location, size_band, funding_stage) values
      ('jobo:stripe', 'jobo', 'Stripe, Inc.', 'https://www.linkedin.com/company/stripe', 'stripe.com', '{Software Development}', 'San Francisco, CA', '5001-10000', 'growth'),
      ('jobo:acme-tx', 'jobo', 'Acme', null, 'acme-build.com', '{Construction}', 'Dallas, TX', '11-50', null),
      ('jobo:acme-sw', 'jobo', 'Acme', null, 'acme.io', '{Software Development}', 'Austin, TX', '51-200', 'series_a')`);
  });
  afterAll(async () => db?.drop());

  it("keeps one row per person across teammates, with details from the latest relation", async () => {
    await relate(accA, "P1", { display_name: "Jane Doe", headline: "VP Sales at Stripe", public_identifier: "jane", connected_at: "2024-01-01" });
    await relate(accB, "P1", { display_name: "Jane Doe", headline: "VP Sales at Stripe", connected_at: "2025-01-01" });
    const p = await person("P1");
    expect(p).toMatchObject({ teammate_count: 2, display_name: "Jane Doe", public_identifier: "jane", sort_name: "Jane Doe", needs_match: true });
    expect(p.account_ids).toEqual([accA, accB]);
    expect(p.first_connected_at.toISOString()).toBe(new Date("2024-01-01").toISOString());
    expect(p.search_text).toContain("vp sales at stripe");

    await pool.query("delete from linkedin_relations where account_id = $1 and provider_id = 'P1'", [accB]);
    expect(await person("P1")).toMatchObject({ teammate_count: 1 });
    await pool.query("delete from linkedin_relations where provider_id = 'P1'");
    expect(await person("P1")).toBeUndefined();
  });

  it("tracks prospect, campaign and conversation status", async () => {
    await relate(accA, "P2", { display_name: "Sam", public_identifier: "sam" });
    expect(await person("P2")).toMatchObject({ is_prospect: false, in_campaign: false, has_conversation: false });

    const prospect = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, public_identifier) values ($1,'u2','u2','sam') returning id", [ws])).rows[0].id;
    expect(await person("P2")).toMatchObject({ is_prospect: true, in_campaign: false });

    const campaign = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'C') returning id", [ws])).rows[0].id;
    await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id, assigned_account_id) values ($1,$2,$3,$4)", [ws, campaign, prospect, accA]);
    expect(await person("P2")).toMatchObject({ in_campaign: true });

    await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'P2')", [ws, accA]);
    expect(await person("P2")).toMatchObject({ has_conversation: true });

    await pool.query("update prospects set deleted_at = now() where id = $1", [prospect]);
    expect(await person("P2")).toMatchObject({ is_prospect: false, in_campaign: false, has_conversation: true });
  });

  it("matches parsed companies with a confidence and skips stale parses", async () => {
    await relate(accA, "P3", { headline: "VP Sales at Stripe" });
    await relate(accA, "P4", { headline: "Engineer at Acme", industry: "Software Development" });
    await relate(accA, "P5", { headline: "Founder at Acme" });
    await relate(accA, "P6", { headline: "Engineer at Unknownco" });
    const rows = [
      { workspace_id: ws, provider_id: "P3", headline: "VP Sales at Stripe", title: "VP Sales", company: "Stripe", past_companies: ["Google"] },
      { workspace_id: ws, provider_id: "P4", headline: "Engineer at Acme", title: "Engineer", company: "Acme", past_companies: [] },
      { workspace_id: ws, provider_id: "P5", headline: "Founder at Acme", title: "Founder", company: "Acme", past_companies: [] },
      { workspace_id: ws, provider_id: "P6", headline: "Engineer at Unknownco", title: "Engineer", company: "Unknownco", past_companies: [] },
      { workspace_id: ws, provider_id: "P3", headline: "an older headline", title: "x", company: "Acme", past_companies: [] },
    ];
    await pool.query("select network_apply_matches($1::jsonb)", [JSON.stringify(rows)]);

    expect(await person("P3")).toMatchObject({
      title: "VP Sales", company_name: "Stripe", past_companies: ["Google"], matched_company_id: "jobo:stripe", match_confidence: "high",
      company_match_name: "Stripe, Inc.", company_size_band: "5001-10000", company_funding_stage: "growth", needs_match: false,
    });
    expect(await person("P4")).toMatchObject({ matched_company_id: "jobo:acme-sw", match_confidence: "medium", company_industries_text: "Software Development" });
    expect(await person("P5")).toMatchObject({ match_confidence: "low" });
    expect(await person("P6")).toMatchObject({ company_name: "Unknownco", matched_company_id: null, match_confidence: null, needs_match: false });

    await relate(accA, "P3", { headline: "CRO at Acme" });
    expect(await person("P3")).toMatchObject({ needs_match: true, company_name: "Stripe" });
  });

  it("folds duplicate companies, lends funding rounds and queues re-matching", async () => {
    const started = (await pool.query("select now() - interval '1 second' as t")).rows[0].t;
    await pool.query(`insert into market_companies (id, source, name, linkedin_url, size_band, last_round_type, last_round_date, funding_stage, employee_count, synced_at) values
      ('funding:li:stripe', 'funding', 'Stripe', 'https://linkedin.com/company/stripe/', null, 'series_i', '2026-06-01', 'series_d_plus', 8000, now()),
      ('jobo:stale', 'jobo', 'Gone Co', null, null, null, null, null, null, now() - interval '2 days')`);
    await pool.query("update market_companies set synced_at = now() where id <> 'jobo:stale'");
    const r = (await pool.query("select market_companies_finalize_sync($1) as r", [started])).rows[0].r;
    expect(r).toMatchObject({ removed: 1 });
    const stripe = (await pool.query("select * from market_companies where id = 'jobo:stripe'")).rows[0];
    expect(stripe).toMatchObject({ merged_into: null, last_round_type: "series_i", funding_stage: "series_d_plus" });
    expect((await pool.query("select merged_into from market_companies where id = 'funding:li:stripe'")).rows[0].merged_into).toBe("jobo:stripe");
    expect(await person("P4")).toMatchObject({ needs_match: true });
  });

  it("is visible to the workspace only, read only, with match stats", async () => {
    const mine = await asUser(pool, alice, (c) => c.query("select provider_id from network_people order by provider_id"));
    expect(mine.rows.map((r) => r.provider_id)).toContain("P2");
    const theirs = await asUser(pool, bob, (c) => c.query("select count(*)::int as n from network_people"));
    expect(theirs.rows[0].n).toBe(0);
    await expect(asUser(pool, alice, (c) => c.query("update network_people set title = 'x'"))).rejects.toThrow();
    await expect(asUser(pool, alice, (c) => c.query("select count(*) from market_companies"))).rejects.toThrow();
    await expect(asUser(pool, alice, (c) => c.query("select network_apply_matches('[]'::jsonb)"))).rejects.toThrow();

    const stats = await asUser(pool, alice, (c) => c.query("select * from network_match_stats($1)", [ws]));
    const a = stats.rows.find((s) => s.account_id === accA);
    expect(a).toMatchObject({ people: 5, with_company: 4, matched: 3, high: 1 });
    const none = await asUser(pool, bob, (c) => c.query("select * from network_match_stats($1)", [ws]));
    expect(none.rows).toEqual([]);
    expect(wsB).toBeTruthy();
  });
});
