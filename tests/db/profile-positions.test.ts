import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("profile positions and company-name keys", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let alice: string, bob: string, ws: string, acc: string;

  const person = async (pid: string) => (await pool.query("select * from network_people where workspace_id = $1 and provider_id = $2", [ws, pid])).rows[0];
  const relate = (pid: string, headline: string) =>
    pool.query(
      `insert into linkedin_relations (account_id, workspace_id, provider_id, headline) values ($1,$2,$3,$4)
       on conflict (account_id, provider_id) do update set headline = excluded.headline, updated_at = now()`,
      [acc, ws, pid, headline],
    );
  const apply = (rows: object[]) => pool.query("select network_apply_matches($1::jsonb) as n", [JSON.stringify(rows)]).then((r) => r.rows[0].n);
  const position = (pid: string, cols: Record<string, unknown>) => {
    const keys = ["workspace_id", "provider_id", ...Object.keys(cols)];
    return pool.query(
      `insert into profile_positions (${keys.join(",")}) values (${keys.map((_, i) => `$${i + 1}`).join(",")})
       on conflict (workspace_id, provider_id) do update set ${Object.keys(cols).map((k) => `${k} = excluded.${k}`).join(", ")}, read_at = now()`,
      [ws, pid, ...Object.values(cols)],
    );
  };

  beforeAll(async () => {
    db = await createTestDatabase("profile_positions");
    pool = db.pool;
    alice = await createUser(pool, "a@pp.com");
    bob = await createUser(pool, "b@pp.com");
    ws = (await asUser(pool, alice, (c) => c.query("select create_company('A') as r"))).rows[0].r.workspace_id;
    await asUser(pool, bob, (c) => c.query("select create_company('B') as r"));
    acc = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'pp_a','running') returning id", [ws])).rows[0].id;
    await pool.query(`insert into market_companies (id, source, name, linkedin_url, size_band, funding_stage) values
      ('jobo:datadog', 'jobo', 'Datadog', 'https://www.linkedin.com/company/datadog', '5001-10000', 'public'),
      ('jobo:stonex', 'jobo', 'StoneX Group Inc.', 'https://www.linkedin.com/company/65706971', '1001-5000', 'public'),
      ('jobo:acme-a', 'jobo', 'Acme', null, '11-50', null),
      ('jobo:acme-b', 'jobo', 'Acme', null, '51-200', null),
      ('jobo:ab', 'jobo', 'AB Group', null, null, null)`);
  });
  afterAll(async () => db?.drop());

  it("drops trailing generic words from company-name keys, but never down to under 3 characters", async () => {
    const r = (await pool.query(`select
      normalize_company_name('Datadog Technologies, Inc.') a, normalize_company_name('The Boston Consulting Group') b,
      normalize_company_name('AB Group') c, normalize_company_name('Stripe, Inc.') d, normalize_company_name('Global Payments Inc') e,
      normalize_company_name('Acme Labs (YC W24)') f, normalize_company_name('Group') g`)).rows[0];
    expect(r).toEqual({ a: "datadog", b: "boston consulting", c: "ab group", d: "stripe", e: "global payments", f: "acme", g: "group" });
    expect((await pool.query("select name_norm from market_companies where id = 'jobo:stonex'")).rows[0].name_norm).toBe("stonex");
  });

  it("matches 'Datadog Technologies' from a headline to Datadog", async () => {
    await relate("H1", "Engineer at Datadog Technologies");
    await apply([{ workspace_id: ws, provider_id: "H1", headline: "Engineer at Datadog Technologies", title: "Engineer", company: "Datadog Technologies", past_companies: [] }]);
    expect(await person("H1")).toMatchObject({ matched_company_id: "jobo:datadog", match_confidence: "high", match_method: "exact_name", company_source: "headline" });
  });

  it("prefers a profile position, matched by the company's LinkedIn page, and re-queues on a new read", async () => {
    await relate("P1", "Building the future of finance");
    await position("P1", { title: "CFO", company_name: "StoneX", company_linkedin_key: null, company_linkedin_id: "65706971", past_companies: ["Goldman Sachs"] });
    expect(await person("P1")).toMatchObject({ needs_match: true });

    await apply([{ workspace_id: ws, provider_id: "P1", headline: "Building the future of finance", title: null, company: null, past_companies: [] }]);
    expect(await person("P1")).toMatchObject({
      title: "CFO", company_name: "StoneX", past_companies: ["Goldman Sachs"], company_source: "profile", company_linkedin_key: "65706971",
      matched_company_id: "jobo:stonex", match_confidence: "high", match_method: "linkedin", company_size_band: "1001-5000", needs_match: false,
    });

    // A newer read queues them again; an ambiguous name without a page falls back to name matching.
    await position("P1", { title: "CEO", company_name: "Acme", company_linkedin_key: "acme-unknown", company_linkedin_id: null, past_companies: [] });
    expect(await person("P1")).toMatchObject({ needs_match: true });
    await apply([{ workspace_id: ws, provider_id: "P1", headline: "Building the future of finance", title: null, company: null, past_companies: [] }]);
    expect(await person("P1")).toMatchObject({ title: "CEO", company_name: "Acme", company_source: "profile", match_method: "exact_name", matched_company_id: "jobo:acme-b" });
  });

  it("follows merged companies and keeps the headline when the profile has no company", async () => {
    await pool.query("insert into market_companies (id, source, name, linkedin_url, merged_into) values ('funding:li:datadog', 'funding', 'Datadog', 'https://www.linkedin.com/company/datadoghq', 'jobo:datadog')");
    await relate("P2", "SRE at Somewhere");
    await position("P2", { title: "SRE", company_name: "Datadog", company_linkedin_key: "datadoghq", past_companies: [] });
    await apply([{ workspace_id: ws, provider_id: "P2", headline: "SRE at Somewhere", title: "SRE", company: "Somewhere", past_companies: [] }]);
    expect(await person("P2")).toMatchObject({ matched_company_id: "jobo:datadog", match_method: "linkedin", company_name: "Datadog" });

    await relate("P3", "Engineer at Datadog");
    await position("P3", { title: null, company_name: null, past_companies: ["Google"] });
    await apply([{ workspace_id: ws, provider_id: "P3", headline: "Engineer at Datadog", title: "Engineer", company: "Datadog", past_companies: [] }]);
    expect(await person("P3")).toMatchObject({ company_source: "headline", company_name: "Datadog", matched_company_id: "jobo:datadog" });
  });

  it("is visible to the workspace only and not writable by users", async () => {
    expect((await asUser(pool, alice, (c) => c.query("select count(*)::int n from profile_positions"))).rows[0].n).toBe(3);
    expect((await asUser(pool, bob, (c) => c.query("select count(*)::int n from profile_positions"))).rows[0].n).toBe(0);
    await expect(asUser(pool, alice, (c) => c.query("update profile_positions set title = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, alice, (c) => c.query("insert into profile_positions (workspace_id, provider_id) values ($1, 'x')", [ws]))).rejects.toThrow(/permission denied/);
  });
});
