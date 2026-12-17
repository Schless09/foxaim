import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = {
  WILBUR_SUPABASE_URL: "https://wilbur.test",
  WILBUR_SUPABASE_SECRET_KEY: "secret",
  CRUSTDATA_API_KEY: "crust",
  HARVEST_API_KEY: "harvest",
};
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

const { findHiringManagers, hiringManagersForCandidate, importRgtmHiringManagers, mpcCrustdataPerson, mpcRgtmRowToPerson, readHiringManagers } = await import("@/lib/mpc/hiringManagers");
const { candidateMatches, runSearch, syncCandidateSearches } = await import("@/lib/mpc/searches");
const { normalizeMpcCandidateProfile } = await import("@/lib/mpc/candidateProfile");

const WS = "11111111-1111-4111-8111-111111111111";
const CAND = "33333333-3333-4333-8333-333333333333";
const desk = { family: "software_backend", track: "ic" as const };
const known = (value: unknown) => ({ value, state: "known" as const, evidence: "said so", source: "transcript" });
const profile = normalizeMpcCandidateProfile({
  current_title: "Senior Software Engineer",
  level: known("senior"),
  location: known("San Francisco, CA"),
  wants: { roles: known(["Backend Engineer"]) },
});
const posted = new Date(Date.now() - 30 * 86_400_000).toISOString();

type Calls = { wilbur: number; crustdata: number; harvest: number; rgtm: number };
let calls: Calls;
let wilburPeople: Array<Record<string, unknown>>;
let crustProfiles: unknown[];
let harvestElements: unknown[];

/** fake-supabase has no rpc: merge company people like the SQL function does. */
function withRpc(fake: FakeDb) {
  (fake.client as unknown as { rpc: unknown }).rpc = async (name: string, args: { rows: Array<Record<string, string>> }) => {
    if (name !== "mpc_merge_company_people") return { data: null, error: { message: "unknown rpc" } };
    const table = (fake.tables.mpc_company_people ??= []);
    for (const r of args.rows) {
      const had = table.find((t) => t.company_domain === r.company_domain && t.linkedin_slug === r.linkedin_slug);
      if (!had) table.push({ id: `p${table.length}`, ...r });
      else for (const k of ["title", "email", "phone", "full_name"]) if (r[k]) had[k] = r[k];
    }
    return { data: args.rows.length, error: null };
  };
}

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = [];
      if (url.includes("/charlotte_company_people?")) {
        calls.wilbur++;
        body = wilburPeople;
      } else if (url.includes("api.crustdata.com")) {
        calls.crustdata++;
        body = { profiles: crustProfiles };
      } else if (url.includes("harvest-api.com")) {
        calls.harvest++;
        body = { elements: harvestElements };
      } else if (url.includes("/handy_jobs?select=id,salary_min")) body = [];
      else if (url.includes("/handy_jobs?")) body = [{ id: "1", title: "Senior Backend Engineer", company_name: "Acme", company_domain: "acme.com", company_linkedin_url: "https://www.linkedin.com/company/acme", location: "San Francisco, CA", listing_url: "https://jobs.acme.com/1", date_posted: posted, latitude: 37.78, longitude: -122.41 }];
      else if (url.includes("/jobo_companies?") && url.includes("company_size")) body = [{ id: "c1", name: "Acme", domain: "acme.com", company_size: "201-500", funding_stage_norm: "series_b" }];
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
}

const crust = (slug: string, title: string) => ({
  basic_profile: { name: slug.replace(/-/g, " "), location: { full_location: "San Francisco" } },
  social_handles: { professional_network_identifier: { profile_url: `https://www.linkedin.com/in/${slug}` } },
  experience: { employment_details: { current: [{ title, company_website_domain: "acme.com" }] } },
});

beforeEach(() => {
  calls = { wilbur: 0, crustdata: 0, harvest: 0, rgtm: 0 };
  wilburPeople = [];
  crustProfiles = [];
  harvestElements = [];
  db = createFakeDb({
    mpc_candidates: [{ id: CAND, workspace_id: WS, full_name: "Jane Doe", status: "active", profile }],
    workspace_settings: [{ workspace_id: WS, mpc_enabled: true }],
  });
  withRpc(db);
  stubFetch();
});
afterEach(() => vi.unstubAllGlobals());

describe("MpcBrain hiring managers", () => {
  it("uses Wilbur and the saved cache first, and pays for nothing when they're enough", async () => {
    wilburPeople = [
      { full_name: "Ann Lee", job_title: "Engineering Manager, Backend", linkedin_url: "https://www.linkedin.com/in/ann-lee", email: "ann@acme.com" },
      { full_name: "Sam Recruiter", job_title: "Technical Recruiter", linkedin_url: "https://www.linkedin.com/in/sam-r" },
    ];
    db.tables.mpc_company_people = [{ id: "x", company_domain: "acme.com", linkedin_slug: "bo-chen", full_name: "Bo Chen", title: "Director of Engineering", email: "", phone: "+1 415 555 0100", source: "rgtm_crustdata" }];
    const r = await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", desk, companySize: "201-500" });
    expect(r.status).toBe("found");
    expect(r.record!.people.map((p) => p.full_name)).toEqual(["Ann Lee", "Bo Chen"]);
    expect(r.record!.people[0].email).toBe("ann@acme.com");
    expect(r.record!.people[1].phone).toBe("+1 415 555 0100");
    expect(calls.crustdata + calls.harvest).toBe(0);
    // Wilbur's pick is now in our cache too.
    expect(db.tables.mpc_company_people.some((p) => p.linkedin_slug === "ann-lee")).toBe(true);
    // Saved picks are reused for 30 days.
    expect((await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", desk })).status).toBe("reused");
    expect(calls.wilbur).toBe(1);
  });

  it("searches Crustdata when the cache is thin, logs the cost, and doesn't search again for 90 days", async () => {
    crustProfiles = [crust("eve-ng", "Engineering Manager"), crust("dan-wu", "VP Engineering")];
    const r = await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", desk, companySize: "201-500" });
    expect(r.record!.people.map((p) => p.slug)).toEqual(["eve-ng", "dan-wu"]);
    expect(r.record!.source).toBe("crustdata");
    expect(calls.crustdata).toBe(1);
    expect(db.tables.mpc_hm_searches).toHaveLength(1);
    expect(Number(db.tables.mpc_hm_searches[0].cost_usd)).toBeCloseTo(0.006, 6);
    // Forced refresh: the cache now has them, and no second paid search inside 90 days.
    db.tables.mpc_company_people = db.tables.mpc_company_people.filter((p) => p.linkedin_slug === "eve-ng");
    await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", desk, force: true });
    expect(calls.crustdata).toBe(1);
  });

  it("falls back to Harvest when Crustdata finds nobody", async () => {
    harvestElements = [{ linkedinUrl: "https://www.linkedin.com/in/kim-park", firstName: "Kim", lastName: "Park", currentPositions: [{ title: "Head of Engineering", companyName: "Acme" }] }];
    const r = await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", companyLinkedinUrl: "https://www.linkedin.com/company/acme", desk });
    expect(r.record!.people[0]).toMatchObject({ full_name: "Kim Park", source: "harvest" });
    expect(r.record!.source).toBe("harvest");
    expect(db.tables.mpc_hm_searches.map((s) => s.provider)).toEqual(["crustdata", "harvest"]);
  });

  it("stops paid searches at the daily cap", async () => {
    db.tables.mpc_hm_searches = [{ id: "s", workspace_id: WS, company_domain: "other.com", desk: "x", provider: "crustdata", found: 1, cost_usd: 5, error: "", created_at: new Date().toISOString() }];
    const r = await findHiringManagers({ workspaceId: WS, domain: "acme.com", companyName: "Acme", desk });
    expect(r.status).toBe("daily_cap");
    expect(calls.crustdata).toBe(0);
  });

  it("skips job-board hosts that aren't the employer", async () => {
    expect((await findHiringManagers({ workspaceId: WS, domain: "boards.greenhouse.io", companyName: "Acme", desk })).status).toBe("no_domain");
    expect(calls.wilbur).toBe(0);
  });

  it("finds them for the candidate's top matches and shows them on the match", async () => {
    wilburPeople = [
      { full_name: "Ann Lee", job_title: "Engineering Manager", linkedin_url: "https://www.linkedin.com/in/ann-lee" },
      { full_name: "Bo Chen", job_title: "Director of Engineering", linkedin_url: "https://www.linkedin.com/in/bo-chen" },
    ];
    const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
    for (const s of searches) await runSearch(db.client as never, s);
    const r = await hiringManagersForCandidate({ workspaceId: WS, candidateId: CAND });
    expect(r).toMatchObject({ companies: 1, found: 1, skipped: "" });
    const m = await candidateMatches({ workspaceId: WS, candidateId: CAND, profile });
    expect(m.matches[0].hm_key).toMatch(/^acme\.com\|software_/);
    const saved = await readHiringManagers(db.client as never, WS, ["acme.com"]);
    expect(saved.get(m.matches[0].hm_key!)?.people[0].full_name).toBe("Ann Lee");
  });

  it("reads a Crustdata profile only when they still work at the company", () => {
    expect(mpcCrustdataPerson(crust("a-b", "CTO") as never, "acme.com")?.title).toBe("CTO");
    const moved = { ...crust("a-b", "CTO"), experience: { employment_details: { current: [{ title: "CTO", company_website_domain: "other.com" }] } } };
    expect(mpcCrustdataPerson(moved as never, "acme.com")).toBeNull();
  });
});

describe("importing the old RecruitchaGTM cache", () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    company_domain_normalized: "acme.com",
    hiring_manager_first_name: "Ann",
    hiring_manager_last_name: "Lee",
    hiring_manager_title: "Engineering Manager",
    hiring_manager_email: "Ann@Acme.com",
    hiring_manager_phone: "",
    hiring_manager_linkedin_url: "",
    hiring_manager_linkedin_url_norm: `ann-${id}`,
    source: "clay_find_email",
    last_seen_at: "2026-12-01T00:00:00Z",
    ...extra,
  });

  it("maps a row, and drops ones with no domain, no profile or a test source", () => {
    expect(mpcRgtmRowToPerson(row("1"))).toMatchObject({ company_domain: "acme.com", linkedin_slug: "ann-1", full_name: "Ann Lee", email: "ann@acme.com", source: "rgtm_clay_find_email" });
    expect(mpcRgtmRowToPerson(row("2", { company_domain_normalized: "" }))).toBeNull();
    expect(mpcRgtmRowToPerson(row("3", { hiring_manager_linkedin_url_norm: "" }))).toBeNull();
    expect(mpcRgtmRowToPerson(row("4", { source: "e2e_cleanup" }))).toBeNull();
  });

  it("does nothing without the old project's key", async () => {
    expect(await importRgtmHiringManagers({ deadline: Date.now() + 5000 })).toMatchObject({ skipped: "not_configured" });
  });

  it("pages through, saves the cursor, and stops when done", async () => {
    envState.RGTM_SUPABASE_URL = "https://rgtm.test";
    envState.RGTM_SUPABASE_SECRET_KEY = "rgtm-secret";
    const pages: Record<string, unknown[]> = { "": Array.from({ length: 1000 }, (_, i) => row(`a${String(i).padStart(4, "0")}`)), a0999: [row("b1")] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calls.rgtm++;
        const after = url.match(/id=gt\.([^&]+)/)?.[1] ?? "";
        return new Response(JSON.stringify(pages[after] ?? []), { status: 200 });
      }),
    );
    try {
      const r = await importRgtmHiringManagers({ deadline: Date.now() + 5000 });
      expect(r).toMatchObject({ imported: 1001, done: true });
      expect(db.tables.mpc_company_people).toHaveLength(1001);
      expect(db.tables.mpc_import_cursors[0]).toMatchObject({ cursor: "b1", rows: 1001, done: true });
      // Done means done: no more reads.
      await importRgtmHiringManagers({ deadline: Date.now() + 5000 });
      expect(calls.rgtm).toBe(2);
    } finally {
      delete envState.RGTM_SUPABASE_URL;
      delete envState.RGTM_SUPABASE_SECRET_KEY;
    }
  });
});
