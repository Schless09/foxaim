import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("MpcBrain tables", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, ws: string, otherWs: string;

  beforeAll(async () => {
    db = await createTestDatabase("mpc");
    pool = db.pool;
    owner = await createUser(pool, "a@x.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('A') as r"))).rows[0].r.workspace_id;
    const other = await createUser(pool, "b@x.com");
    otherWs = (await asUser(pool, other, (c) => c.query("select create_company('B') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  it("is off for every workspace until switched on", async () => {
    expect((await pool.query("select mpc_enabled from workspace_settings where workspace_id = $1", [ws])).rows[0].mpc_enabled).toBe(false);
  });

  it("keeps one interview per Fathom call per workspace, pending by default", async () => {
    await pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [ws]);
    await expect(pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [ws])).rejects.toThrow(/unique/);
    await pool.query("insert into mpc_interviews (workspace_id, fathom_recording_id, occurred_at) values ($1, 42, now())", [otherWs]);
    expect((await pool.query("select decision from mpc_interviews where workspace_id = $1", [ws])).rows).toEqual([{ decision: "pending" }]);
    await expect(pool.query("update mpc_interviews set decision = 'maybe' where workspace_id = $1", [ws])).rejects.toThrow(/check/);
  });

  it("dedupes candidates by email (any case) and won't link another workspace's candidate", async () => {
    const cand = (await pool.query("insert into mpc_candidates (workspace_id, full_name, primary_email) values ($1, 'Jane', 'Jane@x.com') returning id", [ws])).rows[0].id;
    await expect(pool.query("insert into mpc_candidates (workspace_id, full_name, primary_email) values ($1, 'Jane 2', 'jane@X.com')", [ws])).rejects.toThrow(/unique/);
    await expect(pool.query("update mpc_interviews set candidate_id = $1 where workspace_id = $2", [cand, otherWs])).rejects.toThrow(/foreign key/);
    await pool.query("update mpc_interviews set candidate_id = $1, decision = 'mpc' where workspace_id = $2", [cand, ws]);
    await pool.query("insert into mpc_context_items (workspace_id, candidate_id, kind, source, external_id, content_text) values ($1, $2, 'transcript', 'fathom', '42', 'hi')", [ws, cand]);
    await expect(pool.query("insert into mpc_context_items (workspace_id, candidate_id, kind, source, external_id, content_text) values ($1, $2, 'transcript', 'fathom', '42', 'hi')", [ws, cand])).rejects.toThrow(/unique/);
    // Deleting the candidate drops their context and unlinks the interview (its decision stays).
    await pool.query("delete from mpc_candidates where id = $1", [cand]);
    expect((await pool.query("select count(*)::int as n from mpc_context_items")).rows[0].n).toBe(0);
    expect((await pool.query("select decision, candidate_id from mpc_interviews where workspace_id = $1", [ws])).rows).toEqual([{ decision: "mpc", candidate_id: null }]);
  });

  it("lets members read their workspace's rows only, and nobody write directly", async () => {
    expect((await asUser(pool, owner, (c) => c.query("select fathom_recording_id from mpc_interviews"))).rows).toEqual([{ fathom_recording_id: "42" }]);
    const stranger = await createUser(pool, "c@x.com");
    expect((await asUser(pool, stranger, (c) => c.query("select * from mpc_interviews"))).rows).toHaveLength(0);
    await expect(asUser(pool, owner, (c) => c.query("update mpc_interviews set decision = 'not_mpc'"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("insert into mpc_candidates (workspace_id, full_name) values ($1, 'x')", [ws]))).rejects.toThrow(/permission denied/);
  });

  it("keeps each Slack file once per workspace, readable by members only, and accepts slack as a source", async () => {
    const ins = "insert into mpc_resume_inbox (workspace_id, slack_file_id, slack_channel, slack_ts, filename, resume_text, posted_at) values ($1, 'F1', 'C1', '1.0', 'cv.pdf', 'text', now())";
    await pool.query(ins, [ws]);
    await expect(pool.query(ins, [ws])).rejects.toThrow(/unique/);
    expect((await asUser(pool, owner, (c) => c.query("select status from mpc_resume_inbox"))).rows).toEqual([{ status: "unmatched" }]);
    await expect(asUser(pool, owner, (c) => c.query("update mpc_resume_inbox set status = 'dismissed'"))).rejects.toThrow(/permission denied/);
    const cand = (await pool.query("insert into mpc_candidates (workspace_id, full_name, source) values ($1, 'Slack Person', 'slack') returning id", [ws])).rows[0].id;
    await pool.query("insert into mpc_context_items (workspace_id, candidate_id, kind, source, external_id, content_text) values ($1, $2, 'resume', 'slack', 'F1', 'text')", [ws, cand]);
    expect((await pool.query("select mpc_resume_channels from workspace_settings where workspace_id = $1", [ws])).rows[0].mpc_resume_channels).toEqual([]);
  });

  it("shares one search per key, keeps jobs once per search, and hides company stages from members", async () => {
    const cand = (await pool.query("insert into mpc_candidates (workspace_id, full_name) values ($1, 'Searcher') returning id", [ws])).rows[0].id;
    const ins = "insert into mpc_shared_searches (workspace_id, search_key, role_kind, role_family, role_track, market_kind, metro_id) values ($1, 'k1', 'family', 'software_engineering', 'ic', 'metro', 'sf_oakland') returning id";
    const search = (await pool.query(ins, [ws])).rows[0].id;
    await expect(pool.query(ins, [ws])).rejects.toThrow(/unique/);
    await pool.query(ins, [otherWs]);
    await pool.query("insert into mpc_candidate_searches (workspace_id, candidate_id, search_id) values ($1, $2, $3)", [ws, cand, search]);
    // Another workspace can't link to this search.
    const otherCand = (await pool.query("insert into mpc_candidates (workspace_id, full_name) values ($1, 'Other') returning id", [otherWs])).rows[0].id;
    await expect(pool.query("insert into mpc_candidate_searches (workspace_id, candidate_id, search_id) values ($1, $2, $3)", [otherWs, otherCand, search])).rejects.toThrow(/foreign key/);
    const job = "insert into mpc_search_jobs (workspace_id, search_id, warehouse_job_id, title) values ($1, $2, 'handy:1', 'Backend Engineer')";
    await pool.query(job, [ws, search]);
    await expect(pool.query(job, [ws, search])).rejects.toThrow(/unique/);
    expect((await pool.query("select job_terms from mpc_search_jobs")).rows[0].job_terms).toEqual({});
    await pool.query("insert into mpc_company_stages (company_key, stage, state) values ('acme.com', 'series_a', 'known')");
    expect((await asUser(pool, owner, (c) => c.query("select search_key from mpc_shared_searches"))).rows).toEqual([{ search_key: "k1" }]);
    expect((await asUser(pool, owner, (c) => c.query("select title from mpc_search_jobs"))).rows).toEqual([{ title: "Backend Engineer" }]);
    await expect(asUser(pool, owner, (c) => c.query("select * from mpc_company_stages"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("update mpc_shared_searches set status = 'paused'"))).rejects.toThrow(/permission denied/);
    // Deleting the candidate drops their links; the search and its jobs stay.
    await pool.query("delete from mpc_candidates where id = $1", [cand]);
    expect((await pool.query("select count(*)::int as n from mpc_candidate_searches")).rows[0].n).toBe(0);
    expect((await pool.query("select count(*)::int as n from mpc_search_jobs")).rows[0].n).toBe(1);
  });

  it("keeps one verdict per candidate, job and profile version, readable by members only", async () => {
    const cand = (await pool.query("insert into mpc_candidates (workspace_id, full_name) values ($1, 'Judged') returning id", [ws])).rows[0].id;
    const ins = "insert into mpc_match_judgments (workspace_id, candidate_id, warehouse_job_id, profile_hash, cost_usd) values ($1, $2, 'handy:1', 'h1', 0.001)";
    await pool.query(ins, [ws, cand]);
    await expect(pool.query(ins, [ws, cand])).rejects.toThrow(/unique/);
    await pool.query("insert into mpc_match_judgments (workspace_id, candidate_id, warehouse_job_id, profile_hash) values ($1, $2, 'handy:1', 'h2')", [ws, cand]);
    await expect(pool.query("insert into mpc_match_judgments (workspace_id, candidate_id, warehouse_job_id, profile_hash) values ($1, $2, 'handy:1', 'h3')", [otherWs, cand])).rejects.toThrow(/foreign key/);
    expect((await asUser(pool, owner, (c) => c.query("select profile_hash from mpc_match_judgments order by profile_hash"))).rows).toEqual([{ profile_hash: "h1" }, { profile_hash: "h2" }]);
    await expect(asUser(pool, owner, (c) => c.query("delete from mpc_match_judgments"))).rejects.toThrow(/permission denied/);
    await pool.query("delete from mpc_candidates where id = $1", [cand]);
    expect((await pool.query("select count(*)::int as n from mpc_match_judgments")).rows[0].n).toBe(0);
  });

  it("merges company people without a blank wiping a known email, and keeps them from members", async () => {
    const merge = "select mpc_merge_company_people($1::jsonb) as n";
    const first = [{ company_domain: "Acme.com", linkedin_slug: "Ann-Lee", full_name: "Ann Lee", title: "Engineering Manager", email: "ann@acme.com", source: "rgtm_clay" }];
    expect((await pool.query(merge, [JSON.stringify(first)])).rows[0].n).toBe(1);
    // A later search knows a new title but no email; two rows for one person in a batch are fine.
    const later = [
      { company_domain: "acme.com", linkedin_slug: "ann-lee", full_name: "Ann Lee", title: "Director of Engineering", email: "", phone: "+1 415 555 0100", source: "crustdata" },
      { company_domain: "acme.com", linkedin_slug: "ann-lee", full_name: "Ann Lee", title: "", email: "", source: "harvest" },
    ];
    await pool.query(merge, [JSON.stringify(later)]);
    const row = (await pool.query("select company_domain, linkedin_slug, title, email, phone from mpc_company_people")).rows;
    expect(row).toEqual([{ company_domain: "acme.com", linkedin_slug: "ann-lee", title: "Director of Engineering", email: "ann@acme.com", phone: "+1 415 555 0100" }]);
    await expect(asUser(pool, owner, (c) => c.query("select * from mpc_company_people"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query(merge, ["[]"]))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select * from mpc_import_cursors"))).rejects.toThrow(/permission denied/);
  });

  it("keeps one hiring-manager pick per workspace, company and desk, readable by members only", async () => {
    const ins = "insert into mpc_hiring_managers (workspace_id, company_domain, desk, people) values ($1, 'acme.com', 'software_backend:ic', '[]')";
    await pool.query(ins, [ws]);
    await expect(pool.query(ins, [ws])).rejects.toThrow(/unique/);
    await pool.query(ins, [otherWs]);
    await pool.query("insert into mpc_hm_searches (workspace_id, company_domain, desk, provider, cost_usd) values ($1, 'acme.com', 'software_backend:ic', 'crustdata', 0.006)", [ws]);
    expect((await asUser(pool, owner, (c) => c.query("select company_domain from mpc_hiring_managers"))).rows).toEqual([{ company_domain: "acme.com" }]);
    expect((await asUser(pool, await createUser(pool, "d@x.com"), (c) => c.query("select * from mpc_hiring_managers"))).rows).toHaveLength(0);
    expect((await asUser(pool, owner, (c) => c.query("select provider from mpc_hm_searches"))).rows).toEqual([{ provider: "crustdata" }]);
    await expect(asUser(pool, owner, (c) => c.query("delete from mpc_hiring_managers"))).rejects.toThrow(/permission denied/);
  });
});
