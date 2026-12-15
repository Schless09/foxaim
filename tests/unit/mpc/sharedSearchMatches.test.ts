import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import type { MpcCompanyStage } from "@/lib/mpc/companyStage";
import { mergeMpcMatches, type MpcDashboardMatch } from "@/lib/mpc/dashboard-match";
import { rankMpcSearchJobs, type MpcRankableSearchJob } from "@/lib/mpc/sharedSearchMatches";

const known = (value: unknown) => ({ value, state: "known", evidence: "quote", source: "transcript" });

function job(overrides: Partial<MpcRankableSearchJob>): MpcRankableSearchJob {
  return {
    warehouse_job_id: "j1",
    title: "Account Executive",
    company_name: "Acme",
    company_domain: "acme.com",
    company_linkedin_url: "",
    company_logo_url: "",
    warehouse_company_id: "c1",
    listing_url: "https://acme.com/jobs/1",
    location_label: "New York, NY",
    work_model: "hybrid",
    experience_level: "",
    industries: [],
    company_size: "",
    date_posted: "2026-11-01T00:00:00Z",
    first_seen_at: "2026-11-01T01:00:00Z",
    ...overrides,
  };
}

const seriesA: MpcCompanyStage = { stage: "series_a", state: "known", source: "funding_feed", evidence: "", as_of: "" };
const publicCo: MpcCompanyStage = { stage: "public", state: "known", source: "company_profile", evidence: "", as_of: "" };

describe("rankMpcSearchJobs", () => {
  const profile = normalizeMpcCandidateProfile({
    current_company: "Initech",
    wants: { stages: known(["seed", "series_a"]) },
  });

  it("drops dealbreakers and the same opening twice", () => {
    const matches = rankMpcSearchJobs({
      profile,
      jobs: [
        job({}),
        job({ warehouse_job_id: "j1-dup" }),
        job({ warehouse_job_id: "j2", company_name: "Initech", listing_url: "https://initech.com/1" }),
      ],
      stages: new Map(),
    });
    assert.deepEqual(matches.map((m) => m.company_name), ["Acme"]);
    assert.deepEqual(matches[0]?.hiring_managers, []);
  });

  it("gives every role at a company the same industry answer, even when some postings carry none", () => {
    const wantsFintech = normalizeMpcCandidateProfile({
      wants: { stages: known(["seed", "series_a"]), industries: known(["fintech"]) },
    });
    const matches = rankMpcSearchJobs({
      profile: wantsFintech,
      jobs: [
        // Same company from two feeds: one posting knows the industry, the others don't.
        job({ warehouse_job_id: "p1", company_name: "Pinterest", company_domain: "pinterest.com", title: "Staff Engineer, Ads", listing_url: "https://p.com/1" }),
        job({ warehouse_job_id: "p2", company_name: "Pinterest", company_domain: "", warehouse_company_id: "", title: "Staff Engineer, Infra", listing_url: "https://p.com/2" }),
        job({ warehouse_job_id: "p3", company_name: "Pinterest", company_domain: "pinterest.com", title: "Staff Engineer", listing_url: "https://p.com/3", industries: ["Internet", "Social media"] }),
      ],
      stages: new Map(),
    });
    assert.equal(matches.length, 3);
    for (const match of matches) {
      assert.deepEqual(match.disqualified_reasons, ["Outside the industries they want"], `${match.role_title} should share the company's industry`);
    }
  });

  describe("company size against a stated 1-200 want", () => {
    const startupsOnly = normalizeMpcCandidateProfile({
      wants: { company_sizes: known(["1-10", "11-50", "51-200"]) },
    });
    const at = (company: string, id: string, size: string) =>
      job({
        warehouse_job_id: id,
        company_name: company,
        company_domain: `${company.toLowerCase()}.com`,
        warehouse_company_id: id,
        listing_url: `https://${company.toLowerCase()}.com/${id}`,
        title: `Product Manager ${id}`,
        company_size: size,
      });
    const reasons = (jobs: MpcRankableSearchJob[]) =>
      rankMpcSearchJobs({ profile: startupsOnly, jobs, stages: new Map() }).map((m) => m.disqualified_reasons || []);

    it("a known big company is disqualified on every posting", () => {
      assert.ok(reasons([at("HP", "a", "10001+"), at("HP", "b", "10001+")]).every((r) => r.length));
    });

    it("postings that disagree with a gap are unknown, never disqualified, whatever order they arrive in", () => {
      for (const jobs of [[at("Pinterest", "a", "11-50"), at("Pinterest", "b", "10001+")], [at("Pinterest", "b", "10001+"), at("Pinterest", "a", "11-50")]]) {
        assert.deepEqual(reasons(jobs), [[], []]);
      }
    });

    it("a near miss (201-500) stays qualified but ranks after the companies that fit", () => {
      const matches = rankMpcSearchJobs({
        profile: startupsOnly,
        jobs: [at("Midsize", "m", "201-500"), at("Startup", "s", "11-50"), at("Giant", "g", "10001+")],
        stages: new Map(),
      });
      assert.deepEqual(
        matches.map((m) => [m.company_name, m.disqualified_reasons?.length ? "disqualified" : "qualified"]),
        [["Startup", "qualified"], ["Midsize", "qualified"], ["Giant", "disqualified"]]
      );
      assert.ok(matches[1]?.why.risks.includes("Not the company size they want"), "the near miss is still shown");
    });

    it("postings whose sizes join up count as the joined range (51-100 + 51-200 fits 1-200)", () => {
      assert.deepEqual(reasons([at("Fireworks", "a", "51-100"), at("Fireworks", "b", "51-200")]), [[], []]);
    });
  });

  it("hides remote roles, as Monitor Jobs does", () => {
    const matches = rankMpcSearchJobs({
      profile,
      jobs: [
        job({}),
        job({ warehouse_job_id: "r1", company_name: "Remoteco", listing_url: "https://remoteco.com/1", work_model: "Remote", location_label: "Remote" }),
        job({ warehouse_job_id: "r2", company_name: "Labelco", listing_url: "https://labelco.com/1", work_model: "", location_label: "Remote · Austin, TX" }),
      ],
      stages: new Map(),
    });
    assert.deepEqual(matches.map((m) => m.company_name), ["Acme"]);
  });

  it("shows one opening posted in several towns once", () => {
    const matches = rankMpcSearchJobs({
      profile,
      jobs: [
        job({ warehouse_job_id: "kearny", listing_url: "https://viking.com/1", location_label: "Kearny, New Jersey" }),
        job({ warehouse_job_id: "secaucus", listing_url: "https://viking.com/2", location_label: "Secaucus, New Jersey" }),
        job({ warehouse_job_id: "sr", listing_url: "https://viking.com/3", title: "Senior Account Executive" }),
      ],
      stages: new Map(),
    });
    assert.deepEqual(matches.map((m) => m.role_title).sort(), ["Account Executive", "Senior Account Executive"]);
  });

  it("drops a company already submitted, even when the job would otherwise match", () => {
    const matches = rankMpcSearchJobs({
      profile,
      jobs: [
        job({}),
        job({ warehouse_job_id: "cheq", company_name: "CHEQ", listing_url: "https://cheq.com/1" }),
      ],
      stages: new Map(),
      submissions: new Map([
        [
          "company:cheq",
          {
            status: "submitted",
            submitted_at: "2026-11-03T00:00:00Z",
            submission_count: 1,
            role_title: "AE",
            hiring_manager_name: "",
            company_name: "CHEQ",
          },
        ],
      ]),
    });
    assert.deepEqual(matches.map((m) => m.company_name), ["Acme"]);
  });

  it("wanted stage first, unknown next, unwanted last, newest first within a tier", () => {
    const matches = rankMpcSearchJobs({
      profile,
      jobs: [
        job({ warehouse_job_id: "pub", company_name: "BigCo", company_domain: "bigco.com", listing_url: "u:pub", date_posted: "2026-11-04T00:00:00Z" }),
        job({ warehouse_job_id: "unk-old", company_name: "Old", company_domain: "old.com", listing_url: "u:old", date_posted: "2026-10-20T00:00:00Z" }),
        job({ warehouse_job_id: "unk-new", company_name: "New", company_domain: "new.com", listing_url: "u:new", date_posted: "2026-11-03T00:00:00Z" }),
        job({ warehouse_job_id: "a", company_name: "Startup", company_domain: "startup.io", listing_url: "u:a", date_posted: "2026-10-01T00:00:00Z" }),
      ],
      stages: new Map([
        ["bigco.com", publicCo],
        ["startup.io", seriesA],
      ]),
    });
    assert.deepEqual(matches.map((m) => m.company_name), ["Startup", "New", "Old", "BigCo"]);
    assert.equal(matches[0]?.company_stage, "Series A");
    assert.equal(matches[1]?.company_stage, "");
    assert.ok(matches[0]!.preference_score > matches[3]!.preference_score);
    assert.equal(matches[0]?.company_key, "startup.io");
  });
});

describe("mergeMpcMatches", () => {
  const base = (key: string, hms: string[] = []): MpcDashboardMatch => ({
    key,
    role_title: key,
    job_url: "",
    job_location: "",
    date_posted: "",
    company_name: key,
    company_linkedin_url: "",
    company_logo_url: "",
    company_stage: "",
    company_key: "",
    preference_score: 0,
    fit_score: null,
    fit_label: "",
    why: { lifts: [], risks: [], open: [] },
    hiring_managers: hms.map((name) => ({
      id: name,
      full_name: name,
      title: "",
      linkedin_profile_url: "",
      avatar_url: "",
      email: "",
      phone: "",
      contact_lookup: false,
    })),
    found_at: "",
  });

  it("keeps ranked order, carries over hiring managers already found, then appends the rest", () => {
    const merged = mergeMpcMatches([base("a"), base("b")], [base("b", ["Ana"]), base("c", ["Ben"])]);
    assert.deepEqual(merged.map((m) => m.key), ["a", "b", "c"]);
    assert.deepEqual(merged[1]?.hiring_managers.map((hm) => hm.full_name), ["Ana"]);
  });
});
