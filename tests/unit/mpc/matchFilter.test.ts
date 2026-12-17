import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { checkMpcMatch, industriesOverlap, mpcJobLevel, mpcPayFit, type MpcMatchJob } from "@/lib/mpc/matchFilter";

const known = (value: unknown, source = "transcript") => ({ value, state: "known", evidence: "quote", source });
const inferred = (value: unknown) => ({ value, state: "inferred", evidence: "basis", source: "resume" });

function job(overrides: Partial<MpcMatchJob> = {}): MpcMatchJob {
  return {
    title: "Account Executive",
    company_name: "Acme",
    work_model: "",
    experience_level: "",
    industries: [],
    company_size: "",
    stage: null,
    ...overrides,
  };
}

describe("mpcJobLevel", () => {
  it("reads the level the title states, and leaves bare titles unknown", () => {
    assert.equal(mpcJobLevel("Senior Account Executive"), "senior");
    assert.equal(mpcJobLevel("Staff Software Engineer"), "staff");
    assert.equal(mpcJobLevel("Software Engineer II"), "mid");
    assert.equal(mpcJobLevel("VP of Sales"), "vp");
    assert.equal(mpcJobLevel("Head of Product"), "director");
    assert.equal(mpcJobLevel("Account Executive"), null);
    assert.equal(mpcJobLevel("C++ Software Engineer (Early Career)"), "junior");
    assert.equal(mpcJobLevel("Software Engineer, New Grad"), "junior");
    assert.equal(mpcJobLevel("Account Executive", "Entry Level"), null);
    assert.equal(mpcJobLevel("Account Executive", "Senior"), "senior");
  });
});

describe("checkMpcMatch dealbreakers", () => {
  it("unknown facts never drop a job", () => {
    const thin = normalizeMpcCandidateProfile({});
    const check = checkMpcMatch(thin, job({ title: "Principal Engineer", work_model: "onsite" }));
    assert.equal(check.keep, true);
    assert.equal(check.preference_score, 0);
  });

  it("drops the current employer and companies already in process", () => {
    const profile = normalizeMpcCandidateProfile({
      current_company: "Acme, Inc.",
      companies_in_process: [{ company: "Globex", status: "interviewing", evidence: "quote" }],
    });
    assert.equal(checkMpcMatch(profile, job({ company_name: "ACME" })).dropped, "current employer");
    assert.equal(checkMpcMatch(profile, job({ company_name: "Globex LLC" })).keep, false);
    assert.equal(checkMpcMatch(profile, job({ company_name: "Initech" })).keep, true);
  });

  it("drops a company already submitted for this candidate", () => {
    const profile = normalizeMpcCandidateProfile({});
    assert.equal(
      checkMpcMatch(profile, job({ company_name: "CHEQ" }), { submittedCompanies: ["CHEQ, Inc."] }).dropped,
      "already submitted to this company"
    );
    assert.equal(checkMpcMatch(profile, job({ company_name: "Pinwheel" }), { submittedCompanies: ["CHEQ"] }).keep, true);
  });

  it("level band only applies when both levels are known", () => {
    const senior = normalizeMpcCandidateProfile({ level: known("senior", "resume") });
    // Senior, Staff, Lead and Principal are one band: titles vary by company.
    assert.equal(checkMpcMatch(senior, job({ title: "Staff Account Executive" })).keep, true);
    assert.equal(checkMpcMatch(senior, job({ title: "Principal Account Executive" })).keep, true);
    assert.equal(checkMpcMatch(senior, job({ title: "Director of Sales" })).dropped, "level too senior");
    assert.equal(checkMpcMatch(senior, job({ title: "Junior Account Executive" })).dropped, "level too junior");
    assert.equal(checkMpcMatch(senior, job({ title: "Account Executive" })).keep, true);
    const guessed = normalizeMpcCandidateProfile({ level: inferred("senior") });
    assert.equal(checkMpcMatch(guessed, job({ title: "Director of Sales" })).keep, true);
  });

  it("a stated reason makes a step down acceptable", () => {
    const profile = normalizeMpcCandidateProfile({
      level: known("senior", "resume"),
      move: { step_down_reason: known("Wants to get back to hands-on work") },
    });
    assert.equal(checkMpcMatch(profile, job({ title: "Junior Account Executive" })).keep, true);
  });

  it("remote-only candidates drop office jobs; open candidates keep them", () => {
    const remoteOnly = normalizeMpcCandidateProfile({ wants: { work_model: known(["remote"]) } });
    assert.equal(checkMpcMatch(remoteOnly, job({ work_model: "On-site" })).dropped, "remote only");
    assert.equal(checkMpcMatch(remoteOnly, job({ work_model: "Remote" })).keep, true);
    assert.equal(checkMpcMatch(remoteOnly, job({ work_model: "" })).keep, true);
  });

  it("drops industries they said to avoid", () => {
    const profile = normalizeMpcCandidateProfile({ wants: { industries_avoid: known(["gambling", "crypto"]) } });
    assert.equal(checkMpcMatch(profile, job({ industries: ["Gambling Facilities and Casinos"] })).keep, false);
    assert.equal(checkMpcMatch(profile, job({ industries: ["Hospitals and Health Care"] })).keep, true);
  });

  it("visa: drops only when they need sponsorship and the job says it won't", () => {
    const needsVisa = normalizeMpcCandidateProfile({ logistics: { needs_sponsorship: known(true) } });
    const noVisa = job({ terms: { pay: null, flags: ["no_sponsorship"] } });
    assert.equal(checkMpcMatch(needsVisa, noVisa).dropped, "no visa sponsorship");
    assert.equal(checkMpcMatch(needsVisa, job({ terms: { pay: null, flags: ["clearance"] } })).dropped, "needs security clearance");
    assert.equal(checkMpcMatch(needsVisa, job()).keep, true, "a job that doesn't say stays");
    const silent = normalizeMpcCandidateProfile({});
    assert.equal(checkMpcMatch(silent, noVisa).keep, true, "no visa mention ranks normally");
    const guessed = normalizeMpcCandidateProfile({ logistics: { needs_sponsorship: inferred(true) } });
    assert.equal(checkMpcMatch(guessed, noVisa).keep, true, "an inferred need never drops");
  });

  it("salary: drops a band well under a known floor, except for sales", () => {
    const engineer = normalizeMpcCandidateProfile({
      wants: { roles: known(["Backend Engineer"]) },
      logistics: { salary_floor: known({ amount: 200000, currency: "USD", period: "year" }) },
    });
    const band = (max: number) =>
      job({ title: "Senior Software Engineer", terms: { pay: { min: max - 30000, max, currency: "USD", period: "year" }, flags: [] } });
    assert.equal(checkMpcMatch(engineer, band(170000)).dropped, "pays below their floor");
    assert.equal(checkMpcMatch(engineer, band(190000)).keep, true, "within 10% is a risk, not a drop");
    assert.equal(checkMpcMatch(engineer, job({ title: "Senior Software Engineer" })).keep, true, "no band stays");

    const seller = normalizeMpcCandidateProfile({
      wants: { roles: known(["Enterprise Account Executive"]) },
      logistics: { salary_floor: known({ amount: 200000, currency: "USD", period: "year" }) },
    });
    const lowBase = job({ terms: { pay: { min: 110000, max: 130000, currency: "USD", period: "year" }, flags: [] } });
    assert.equal(checkMpcMatch(seller, lowBase).keep, true);
  });
});

describe("mpcPayFit", () => {
  const profile = normalizeMpcCandidateProfile({
    logistics: { salary_floor: known({ amount: 100, currency: "USD", period: "hour" }) },
  });
  const at = (min: number, max: number, currency = "USD") =>
    mpcPayFit(profile, job({ terms: { pay: { min, max, currency, period: "year" }, flags: [] } }));
  it("compares annualised pay to the floor", () => {
    assert.equal(at(210000, 250000), "above");
    assert.equal(at(180000, 220000), "spans");
    assert.equal(at(170000, 200000), "near");
    assert.equal(at(120000, 150000), "below");
    assert.equal(at(120000, 150000, "EUR"), "unknown");
    assert.equal(mpcPayFit(profile, job()), "unknown");
  });
});

describe("checkMpcMatch preferences (ordering rule)", () => {
  const profile = normalizeMpcCandidateProfile({
    wants: {
      stages: known(["seed", "series_a"]),
      industries: known(["health tech"]),
      company_sizes: known(["11-50", "51-200"]),
    },
  });

  it("known-good > unknown > known-bad, and preference misses still keep the job", () => {
    const good = checkMpcMatch(profile, job({ stage: "seed", industries: ["Hospitals and Health Care"], company_size: "11-50" }));
    const unknown = checkMpcMatch(profile, job());
    const bad = checkMpcMatch(profile, job({ stage: "public", industries: ["Banking"], company_size: "10001+" }));
    assert.equal(bad.keep, true);
    assert.ok(good.preference_score > unknown.preference_score);
    assert.ok(unknown.preference_score > bad.preference_score);
    assert.deepEqual(good.preferences, { stage: "good", industry: "good", size: "good", work_model: "unknown" });
  });

  it("one minor fact moves the score by at most one step", () => {
    const base = checkMpcMatch(profile, job({ stage: "seed" }));
    const plusSize = checkMpcMatch(profile, job({ stage: "seed", company_size: "10001+" }));
    assert.equal(Math.abs(base.preference_score - plusSize.preference_score), 1);
  });
});

describe("industriesOverlap", () => {
  it("matches recruiter shorthand to company industries", () => {
    assert.equal(industriesOverlap(["fintech"], ["Financial Services"]), true);
    assert.equal(industriesOverlap(["healthtech"], ["Hospitals and Health Care"]), true);
    assert.equal(industriesOverlap(["fintech"], ["Software Development"]), false);
    assert.equal(industriesOverlap(["AI document automation / unstructured data processing"], ["Data Collection & Internet Portals"]), false);
  });
});

describe("checkMpcMatch staffing companies", () => {
  it("drops a company marked staffing, with or without a profile", () => {
    const profile = normalizeMpcCandidateProfile({});
    assert.equal(checkMpcMatch(profile, job({ stage: "agency" })).dropped, "staffing company");
    assert.equal(checkMpcMatch(null, job({ stage: "agency" })).keep, false);
    assert.equal(checkMpcMatch(null, job({ stage: "seed" })).keep, true);
  });
});
