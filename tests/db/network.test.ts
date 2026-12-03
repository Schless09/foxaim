import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("network_people + company matching", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, outsider: string;
  let ws: string, otherWs: string, accA: string, accB: string;

  const person = (id: string) => pool.query("select * from network_people where workspace_id = $1 and provider_id = $2", [ws, id]).then((r) => r.rows[0]);
  const relate = (acc: string, id: string, extra: Record<string, unknown> = {}) => {
    const cols = ["account_id", "workspace_id", "provider_id", ...Object.keys(extra)];
    const vals = [acc, ws, id, ...Object.values(extra)];
    const set = Object.keys(extra).map((k) => `${k} = excluded.${k}`).join(", ");
    return pool.query(
      `insert into linkedin_relations (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})
       on conflict (account_id, provider_id) do ${set ? `update set ${set}` : "nothing"}`,
      vals,
    );
  };
  const company = (id: string, name: string, extra: Record<string, unknown> = {}) => {
    const cols = ["id", "name", ...Object.keys(extra)];
    return pool.query(`insert into company_directory (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`, [id, name, ...Object.values(extra)]);
  };

  beforeAll(async () => {
    db = await createTestDatabase("network");
    pool = db.pool;
    owner = await createUser(pool, "owner@n.com");
    outsider = await createUser(pool, "out@n.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('N') as r"))).rows[0].r.workspace_id;
    otherWs = (await asUser(pool, outsider, (c) => c.query("select create_company('O') as r"))).rows[0].r.workspace_id;
    accA = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, display_name) values ($1,'n_a','Ann') returning id", [ws])).rows[0].id;
    accB = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, display_name) values ($1,'n_b','Bob') returning id", [ws])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  it("normalizes company names, sizes and LinkedIn keys", async () => {
    const r = await pool.query(`select
      network_company_name_key('The Acme Company, Inc.') a, network_company_name_key('AT&T') b, network_company_name_key('Foo GmbH') c,
      network_company_name_key('Bar L.L.C.') d, network_company_name_key('  ') e,
      network_size_band('51-100') s1, network_size_band('10,001+') s2, network_size_band('44') s3, network_size_band('Self-employed') s4,
      network_linkedin_company_key('https://www.linkedin.com/company/Stripe/') k1, network_linkedin_company_key('https://www.linkedin.com/company/65706971') k2`);
    expect(r.rows[0]).toEqual({ a: "acme company", b: "at and t", c: "foo", d: "bar", e: null, s1: "51-200", s2: "10001+", s3: "11-50", s4: null, k1: "stripe", k2: "65706971" });
  });

  it("builds one row per person from relations and keeps it current", async () => {
    await relate(accA, "P1", { public_identifier: "jane", first_name: "Jane", last_name: "Doe", headline: "VP Sales at Stripe", connected_at: "2026-01-01" });
    await relate(accB, "P1", { public_identifier: "jane", display_name: "Jane Doe", connected_at: "2026-02-01" });
    let p = await person("P1");
    expect(p.teammate_count).toBe(2);
    expect(p.account_ids).toEqual([accA, accB]);
    expect(p.sort_name).toBe("Jane Doe");
    expect(p.headline).toBe("VP Sales at Stripe");

    await pool.query("delete from linkedin_relations where account_id = $1 and provider_id = 'P1'", [accB]);
    p = await person("P1");
    expect(p.teammate_count).toBe(1);
    await pool.query("delete from linkedin_relations where provider_id = 'P1'");
    expect(await person("P1")).toBeUndefined();
  });

  it("tracks prospect, campaign and conversation flags", async () => {
    await relate(accA, "P2", { public_identifier: "sam" });
    expect(await person("P2")).toMatchObject({ is_prospect: false, in_campaign: false, has_conversation: false });

    // Matched by public identifier before the LinkedIn id is resolved.
    const pr = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, public_identifier) values ($1,'u2','u2','sam') returning id", [ws])).rows[0].id;
    expect((await person("P2")).is_prospect).toBe(true);
    const camp = (await pool.query("insert into campaigns (workspace_id, name) values ($1,'C') returning id", [ws])).rows[0].id;
    await pool.query("insert into campaign_prospects (workspace_id, campaign_id, prospect_id) values ($1,$2,$3)", [ws, camp, pr]);
    expect((await person("P2")).in_campaign).toBe(true);
    await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id) values ($1,$2,'P2')", [ws, accA]);
    expect((await person("P2")).has_conversation).toBe(true);

    await pool.query("delete from campaign_prospects where prospect_id = $1", [pr]);
    expect((await person("P2")).in_campaign).toBe(false);
    await pool.query("update prospects set deleted_at = now() where id = $1", [pr]);
    expect((await person("P2")).is_prospect).toBe(false);
  });

  it("clears the parsed role and match when the headline changes", async () => {
    await relate(accA, "P3", { headline: "Engineer at Foo" });
    await pool.query("update network_people set current_company = 'Foo', company_source = 'headline', headline_parsed_at = now(), company_match = 'none' where provider_id = 'P3'");
    await relate(accA, "P3", { headline: "Engineer at Bar" });
    expect(await person("P3")).toMatchObject({ current_company: null, headline_parsed_at: null, company_match: null });

    // A company from a full profile survives a headline change.
    await pool.query("update network_people set current_company = 'Bar', company_source = 'profile', headline_parsed_at = now() where provider_id = 'P3'");
    await relate(accA, "P3", { headline: "Building something new" });
    expect(await person("P3")).toMatchObject({ current_company: "Bar", company_source: "profile", headline_parsed_at: null });
  });

  it("matches companies with a confidence", async () => {
    await company("00000000-0000-0000-0000-000000000001", "Stripe, Inc.", { linkedin_url: "https://www.linkedin.com/company/stripe", industries: ["Software Development"] });
    await company("00000000-0000-0000-0000-000000000002", "Mercury", { industries: ["Banking"], hq_location: "San Francisco, CA" });
    await company("00000000-0000-0000-0000-000000000003", "Mercury", { industries: ["Insurance"], hq_location: "Los Angeles, CA" });
    await company("00000000-0000-0000-0000-000000000004", "Datadog", { size_raw: "5001-10000" });

    const set = (id: string, cols: string) => pool.query(`update network_people set ${cols}, headline_parsed_at = now() where provider_id = $1`, [id]);
    for (const id of ["M1", "M2", "M3", "M4", "M5", "M6"]) await relate(accA, id, { industry: id === "M3" ? "Banking" : null, location: id === "M3" ? "San Francisco Bay Area" : null });
    await set("M1", "company_linkedin_key = 'stripe', company_source = 'profile'");
    await set("M2", "current_company = 'Stripe'");
    await set("M3", "current_company = 'Mercury'");
    await set("M4", "current_company = 'DataDog Inc'");
    await set("M5", "current_company = 'Datadog HQ'");
    await set("M6", "current_company = 'Totally Unknown Widgets'");
    await relate(accA, "M7", {}); // no headline parsed yet: skipped

    const n = (await pool.query("select match_network_companies($1) as n", [ws])).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(6);
    const got = Object.fromEntries(
      (await pool.query("select provider_id, company_id, company_match, company_match_method from network_people where workspace_id = $1 and provider_id like 'M%'", [ws])).rows.map((r) => [r.provider_id, r]),
    );
    expect(got.M1).toMatchObject({ company_id: "00000000-0000-0000-0000-000000000001", company_match: "high", company_match_method: "linkedin" });
    expect(got.M2).toMatchObject({ company_id: "00000000-0000-0000-0000-000000000001", company_match: "high", company_match_method: "exact_name" });
    expect(got.M3).toMatchObject({ company_id: "00000000-0000-0000-0000-000000000002", company_match: "medium", company_match_method: "exact_name" });
    expect(got.M4).toMatchObject({ company_id: "00000000-0000-0000-0000-000000000004", company_match: "high" });
    expect(got.M5).toMatchObject({ company_id: "00000000-0000-0000-0000-000000000004", company_match: "low", company_match_method: "fuzzy_name" });
    expect(got.M6).toMatchObject({ company_id: null, company_match: "none" });
    expect(got.M7).toMatchObject({ company_match: null });

    const stats = (await pool.query("select * from network_match_stats($1) where account_id = $2", [ws, accA])).rows[0];
    expect(Number(stats.high)).toBeGreaterThanOrEqual(3);
  });

  it("is readable by workspace members only and not writable by users", async () => {
    const mine = await asUser(pool, owner, (c) => c.query("select count(*)::int n from network_people where workspace_id = $1", [ws]));
    expect(mine.rows[0].n).toBeGreaterThan(0);
    const theirs = await asUser(pool, outsider, (c) => c.query("select count(*)::int n from network_people where workspace_id = $1", [ws]));
    expect(theirs.rows[0].n).toBe(0);
    const view = await asUser(pool, outsider, (c) => c.query("select count(*)::int n from team_network where workspace_id = $1", [ws]));
    expect(view.rows[0].n).toBe(0);
    await expect(asUser(pool, owner, (c) => c.query("update network_people set is_prospect = true where workspace_id = $1", [ws]))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select match_network_companies($1)", [ws]))).rejects.toThrow(/permission denied/);
    const dir = await asUser(pool, outsider, (c) => c.query("select count(*)::int n from company_directory"));
    expect(dir.rows[0].n).toBe(4);
    expect(otherWs).toBeTruthy();
  });
});
