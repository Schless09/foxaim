import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { WILBUR_SUPABASE_URL: "https://wilbur.test", WILBUR_SUPABASE_SECRET_KEY: "secret" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

const { candidateMatches, runDueSearches, runSearch, syncCandidateSearches } = await import("@/lib/mpc/searches");
const { normalizeMpcCandidateProfile } = await import("@/lib/mpc/candidateProfile");

const WS = "11111111-1111-4111-8111-111111111111";
const CAND = "33333333-3333-4333-8333-333333333333";
const known = (value: unknown) => ({ value, state: "known" as const, evidence: "said so", source: "transcript" });

const profile = normalizeMpcCandidateProfile({
  current_title: "Senior Software Engineer",
  level: known("senior"),
  location: known("San Francisco, CA"),
  wants: {
    roles: known(["Backend Engineer"]),
    work_model: known(["hybrid", "onsite"]),
    locations: known(["San Francisco"]),
    stages: known(["seed", "series_a"]),
  },
});

// 30 days old: inside the 21 to 50 day target window.
const posted = new Date(Date.now() - 30 * 86_400_000).toISOString();
const handyRows = [
  { id: "1", title: "Senior Backend Engineer", company_name: "Acme", company_domain: "acme.com", location: "San Francisco, CA", is_remote: false, listing_url: "https://jobs.acme.com/1", date_posted: posted, latitude: 37.78, longitude: -122.41, is_staffing: false },
  { id: "2", title: "Backend Engineer", company_name: "Acme Staffing", company_domain: "acmestaffing.com", location: "San Francisco, CA", is_remote: false, listing_url: "https://x/2", date_posted: posted, latitude: 37.78, longitude: -122.41, is_staffing: false },
  { id: "3", title: "Backend Engineer", company_name: "FarCo", company_domain: "farco.com", location: "Fresno, CA", is_remote: false, listing_url: "https://x/3", date_posted: posted, latitude: 36.74, longitude: -119.78, is_staffing: false },
];

function wilbur() {
  const urls: string[] = [];
  const fetcher = vi.fn(async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    let body: unknown = [];
    if (url.includes("/handy_jobs?select=id,salary_min")) body = [{ id: "1", salary_min: 180000, salary_max: 220000, salary_currency: "USD", description: "Hybrid, 3 days in our SF office." }];
    else if (url.includes("/handy_jobs?")) body = handyRows;
    else if (url.includes("/jobo_companies?") && url.includes("company_size")) body = [{ id: "c1", name: "Acme", domain: "acme.com", industries: ["Software Development"], company_size: "11-50", funding_stage_norm: "series_a" }];
    else if (url.includes("/funding_events?")) body = [{ company_domain: "acme.com", round_type: "Series A", announced_at: "2026-09-01" }];
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", fetcher);
  return { urls, fetcher };
}

beforeEach(() => {
  db = createFakeDb({
    mpc_candidates: [{ id: CAND, workspace_id: WS, status: "active", title: "Senior Software Engineer", profile }],
    workspace_settings: [{ workspace_id: WS, mpc_enabled: true }],
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("MpcBrain shared searches", () => {
  it("points a candidate at one SF search for their role family, and reuses it", async () => {
    const a = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    expect(a.searches.length).toBeGreaterThan(0);
    expect(a.searches.every((s) => s.market_kind === "metro" && s.metro_id === "sf_oakland")).toBe(true);
    const again = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    expect(again.searches.map((s) => s.id)).toEqual(a.searches.map((s) => s.id));
    expect(db.tables.mpc_shared_searches).toHaveLength(a.searches.length);
    expect(db.tables.mpc_candidate_searches).toHaveLength(a.searches.length);
  });

  it("searches SF when the call names no place, and where they said when it does", async () => {
    const kelsey = normalizeMpcCandidateProfile({ current_title: "Lead Engineer", level: known("lead"), wants: { roles: known(["Software Engineer"]), work_model: known(["hybrid"]) } });
    const dhiman = normalizeMpcCandidateProfile({ current_title: "Tech Lead", level: known("lead") });
    const nyc = normalizeMpcCandidateProfile({ current_title: "Backend Engineer", location: known("New York, NY"), wants: { roles: known(["Backend Engineer"]) } });
    db.tables.mpc_candidates.push(
      { id: "k", workspace_id: WS, status: "active", title: "Lead Engineer", profile: kelsey },
      { id: "d", workspace_id: WS, status: "active", title: "Tech Lead", profile: dhiman },
      { id: "n", workspace_id: WS, status: "active", title: "Backend Engineer", profile: nyc },
    );
    const k = await syncCandidateSearches({ workspaceId: WS, candidateId: "k", runNew: false });
    expect(k.searches.length).toBeGreaterThan(0);
    expect(k.searches.every((s) => s.metro_id === "sf_oakland")).toBe(true);
    const d = await syncCandidateSearches({ workspaceId: WS, candidateId: "d", runNew: false });
    // No wanted role either: their current title ("Tech Lead") still gives a search.
    expect(d.searches.length).toBeGreaterThan(0);
    expect(d.searches.every((s) => s.metro_id === "sf_oakland")).toBe(true);
    const n = await syncCandidateSearches({ workspaceId: WS, candidateId: "n", runNew: false });
    expect(n.searches.length).toBeGreaterThan(0);
    expect(n.searches.some((s) => s.metro_id === "sf_oakland")).toBe(false);
  });

  it("reads Wilbur, drops agencies and jobs outside the metro, and stores pay and stage", async () => {
    const { urls } = wilbur();
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    const r = await runSearch(db.client as never, searches[0]);
    expect(r).toMatchObject({ ok: true, found: 1 });
    expect(urls[0]).toContain("/rest/v1/handy_jobs?");
    expect(urls[0]).toContain("latitude=gte.");
    const jobs = db.tables.mpc_search_jobs;
    expect(jobs.map((j) => j.company_name)).toEqual(["Acme"]);
    expect(jobs[0].job_terms).toMatchObject({ pay: { min: 180000, max: 220000 } });
    expect(jobs[0].work_model).toBe("hybrid");
    expect(db.tables.mpc_company_stages[0]).toMatchObject({ company_key: "acme.com", stage: "series_a" });
    expect(db.tables.mpc_shared_searches[0]).toMatchObject({ last_run_status: "ok", last_run_jobs: 1 });
  });

  it("ranks the stored jobs for the candidate", async () => {
    wilbur();
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    for (const s of searches) await runSearch(db.client as never, s);
    const m = await candidateMatches({ workspaceId: WS, candidateId: CAND, profile });
    expect(m.jobs).toBe(1);
    expect(m.matches[0]).toMatchObject({ company_name: "Acme", company_stage: "Series A" });
    expect(m.matches[0].fit_score).toBeGreaterThan(45);
  });

  it("holds back roles under 21 days old until they reach the window", async () => {
    wilbur();
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    for (const s of searches) await runSearch(db.client as never, s);
    const young = new Date(Date.now() - 10 * 86_400_000).toISOString();
    for (const row of db.tables.mpc_search_jobs ?? []) (row as { date_posted: string }).date_posted = young;
    const m = await candidateMatches({ workspaceId: WS, candidateId: CAND, profile });
    expect(m.jobs).toBe(0);
    expect(m.newer).toBe(1);
    expect(m.matches).toEqual([]);
  });

  it("a failed read is recorded and leaves the search due", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    const r = await runSearch(db.client as never, searches[0]);
    expect(r.ok).toBe(false);
    expect(db.tables.mpc_shared_searches[0]).toMatchObject({ last_run_status: "error" });
    expect(db.tables.mpc_shared_searches[0].last_run_at ?? null).toBeNull();
  });

  it("the sweep runs due searches with a candidate in an MPC workspace", async () => {
    wilbur();
    await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    const results = await runDueSearches({ deadline: Date.now() + 60_000 });
    expect(results.length).toBe(db.tables.mpc_shared_searches.length);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await runDueSearches({ deadline: Date.now() + 60_000 })).toEqual([]);
  });

  it("an off-market candidate's searches pause", async () => {
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    db.tables.mpc_candidates[0].status = "placed";
    await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    expect(db.tables.mpc_shared_searches.every((s) => s.status === "paused")).toBe(true);
    expect(db.tables.mpc_candidate_searches).toHaveLength(searches.length);
  });
});
