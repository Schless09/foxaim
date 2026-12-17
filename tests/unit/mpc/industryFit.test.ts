import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { applyMpcAnswer, normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import {
  buildIndustryExpandPrompt,
  buildIndustryJudgePrompt,
  companyMayFitIndustries,
  industryAnswers,
  industryWantSetKey,
  mpcCompanyAbout,
  parseIndustryExpansion,
  parseIndustryJudgeResponse,
  resolveIndustryVerdict,
  usableIndustryVerdicts,
  type CompanyIndustryAnswers,
  type IndustryFitAnswer,
} from "@/lib/mpc/industryFit";
import { mpcCriterionCanDisqualify, mpcPreferenceDisqualifyReasons } from "@/lib/mpc/matchCriteria";
import { checkMpcMatch, mpcIndustriesForAiCheck, type MpcMatchJob } from "@/lib/mpc/matchFilter";
import { scoreMpcMatch } from "@/lib/mpc/matchScore";
import {
  mpcIndustryCheckTargets,
  mpcIndustryCompanyKey,
  mpcJudgeShortlist,
  rankMpcSearchJobs,
  type MpcRankableSearchJob,
} from "@/lib/mpc/sharedSearchMatches";

const known = (value: unknown) => ({ value, state: "known" as const, evidence: "quote", source: "transcript" });

/** A niche with no rule in the keyword table. */
const WANTED = ["Legal ops", "Dev tools"];

const company = (overrides: Record<string, unknown> = {}) => ({
  name: "Acme",
  domain: "acme.com",
  industries: ["Software Development"],
  categories: ["saas"],
  summary: "",
  company_size: "",
  last_funding_round_date: "",
  ...overrides,
});

const expansion = parseIndustryExpansion(
  JSON.stringify({
    industries: [
      { industry: "legal ops", labels: ["Legal Services", "Law Practice", "Software Development"], terms: ["contract lifecycle", "law firms", "in-house legal", "ai", "sox", "platform", "enterprise legal spend management tooling"] },
      { industry: "Something else", labels: ["x-ray"], terms: [] },
    ],
  }),
  WANTED
);

describe("AI industry check: which companies get read", () => {
  it("keeps the model's words under the candidate's own spelling and drops what it invented", () => {
    assert.deepEqual([...expansion.keys()], ["Legal ops"]);
    // Too short, too generic, or too long to ever match a description word for word.
    assert.deepEqual(expansion.get("Legal ops")?.terms, ["contract lifecycle", "law firms", "in-house legal", "sox"]);
    assert.equal(companyMayFitIndustries(WANTED, company({ summary: "Equinox gyms." }), expansion), false, "'sox' inside a word");
    assert.equal(companyMayFitIndustries(WANTED, company({ summary: "We automate SOX testing." }), expansion), true);
    // A label half the warehouse carries would make every company a candidate.
    assert.deepEqual(expansion.get("Legal ops")?.labels, ["legal services", "law practice"]);
    assert.deepEqual(parseIndustryExpansion("not json", WANTED).size, 0);
  });

  it("still uses the keyword table when the model gave nothing", () => {
    const devtools = company({ summary: "A CI/CD platform for engineering teams." });
    assert.equal(companyMayFitIndustries(WANTED, devtools, new Map()), true);
  });

  it("asks about each wanted industry once, whatever the order or case", () => {
    assert.equal(industryWantSetKey(["Dev tools", "legal ops", "Legal Ops "]), industryWantSetKey(["Legal ops", "dev tools"]));
    assert.ok(buildIndustryExpandPrompt(WANTED).includes("- Legal ops\n- Dev tools"));
  });
});


describe("AI industry check: the verdict", () => {
  const rows = [
    { ...company({ name: "Clausely", summary: "Contract tooling for law firms." }), ref: "clausely.com" },
    { ...company({ name: "Tablebook", summary: "Scheduling for restaurants." }), ref: "tablebook.com" },
    { ...company({ name: "Mystery Co", summary: "" }), ref: "mystery.com" },
  ];

  it("shows the model the description, capped, and the industries as written", () => {
    const prompt = buildIndustryJudgePrompt(WANTED, [{ ...rows[0]!, summary: "x".repeat(2000) }]);
    assert.ok(prompt.includes("### C1\nName: Clausely"));
    assert.ok(prompt.includes("- Legal ops"));
    assert.ok(!prompt.includes("x".repeat(401)));
  });

  it("only accepts companies it was asked about and industries the candidate named; unsure is its own answer", () => {
    const verdicts = parseIndustryJudgeResponse(
      JSON.stringify({
        companies: [
          { ref: "C1", in: [{ industry: "legal ops", why: "contract tooling for law firms" }, { industry: "Fintech", why: "" }] },
          { ref: "c2", in: [] },
          { ref: "C3", unsure: true, in: [] },
          { ref: "C9", in: ["Legal ops"] },
        ],
      }),
      rows.map((row) => row.ref),
      WANTED
    );
    assert.deepEqual(
      [...verdicts.entries()],
      [
        ["clausely.com", { in: ["Legal ops"], unsure: false }],
        ["tablebook.com", { in: [], unsure: false }],
        ["mystery.com", { in: [], unsure: true }],
      ]
    );
  });

  it("saves an answer for every industry asked, so none is asked twice", () => {
    assert.deepEqual([...industryAnswers(WANTED, { in: ["Legal ops"], unsure: false })], [["legal ops", "in"], ["dev tools", "out"]]);
    // "Unsure" is saved too (not asked again), but the rules decide for it.
    const unsure = industryAnswers(WANTED, { in: [], unsure: true });
    assert.deepEqual([...unsure.values()], ["unknown", "unknown"]);
    assert.equal(usableIndustryVerdicts(unsure).size, 0);
  });

  const answers = (entries: Array<[string, IndustryFitAnswer]>) => new Map(entries);

  it("the model decides whenever it answered", () => {
    const saas = company({ summary: "A CI/CD platform for engineering teams." });
    // The rules say dev tools; the model read the description and said no.
    assert.deepEqual(resolveIndustryVerdict(WANTED, saas, answers([["dev tools", "out"], ["legal ops", "out"]])), []);
    assert.deepEqual(resolveIndustryVerdict(WANTED, saas, answers([["dev tools", "in"]])), ["Dev tools"]);
  });

  it("falls back to the rules when the company got no answer, or an unsure one", () => {
    const saas = company({ summary: "A CI/CD platform for engineering teams." });
    assert.deepEqual(resolveIndustryVerdict(WANTED, saas, undefined), ["Dev tools"]);
    assert.deepEqual(resolveIndustryVerdict(WANTED, saas, answers([["dev tools", "unknown"]])), ["Dev tools"]);
  });
});

describe("what the AI reads about a company", () => {
  it("uses the long description when the short summary is empty (three in four warehouse companies)", () => {
    assert.equal(mpcCompanyAbout("Contract tooling for law firms.", "A longer write-up."), "Contract tooling for law firms.");
    assert.equal(mpcCompanyAbout("  ", "Treasury and accounting\n software for governments."), "Treasury and accounting software for governments.");
    assert.equal(mpcCompanyAbout(null, null), "");
    assert.equal(mpcCompanyAbout("", "x".repeat(5000)).length, 600);
  });
});

/** A job post the way the dashboard ranks it. */
const posting = (overrides: Partial<MpcRankableSearchJob> = {}): MpcRankableSearchJob => ({
  warehouse_job_id: `job-${overrides.company_domain || overrides.company_name || "x"}-${overrides.title || "t"}`,
  title: "Director of Finance",
  company_name: "Acme",
  company_domain: "acme.com",
  company_linkedin_url: "",
  company_logo_url: "",
  warehouse_company_id: "",
  listing_url: "",
  location_label: "San Francisco, CA",
  work_model: "",
  experience_level: "",
  industries: [],
  company_size: "",
  date_posted: "2026-11-10",
  first_seen_at: "2026-11-10",
  ...overrides,
});

const biotech = normalizeMpcCandidateProfile({
  wants: { roles: known(["Director of Finance"]), industries: known(["Biotech"]), industries_avoid: known(["Crypto"]) },
});

describe("AI industry answers on job posts", () => {
  const arsenal = posting({ company_name: "Arsenal Bio", company_domain: "arsenalbio.com", industries: ["Research & Development"] });
  const quince = posting({ company_name: "Quince", company_domain: "quince.com", industries: ["Flowers, Gifts & Specialty Stores"] });
  const bitdeer = posting({ company_name: "Bitdeer", company_domain: "bitdeer.com", industries: ["Electronics"] });
  const jobs = [arsenal, quince, bitdeer];
  const stages = new Map();
  const saved: CompanyIndustryAnswers = new Map([
    ["arsenalbio.com", new Map<string, IndustryFitAnswer>([["biotech", "in"], ["crypto", "out"]])],
    ["quince.com", new Map<string, IndustryFitAnswer>([["biotech", "out"], ["crypto", "out"]])],
    ["bitdeer.com", new Map<string, IndustryFitAnswer>([["biotech", "out"], ["crypto", "in"]])],
  ]);
  const rank = (industryAnswers?: CompanyIndustryAnswers) =>
    new Map(rankMpcSearchJobs({ profile: biotech, jobs, stages, industryAnswers }).map((m) => [m.company_name, m]));

  it("without answers the labels decide: a biotech filed under R&D is disqualified", () => {
    const byName = rank();
    assert.deepEqual(byName.get("Arsenal Bio")?.disqualified_reasons, ["Outside the industries they want"]);
    assert.deepEqual(byName.get("Quince")?.disqualified_reasons, ["Outside the industries they want"]);
  });

  it("the AI's answer brings it back, named in their words, and keeps the retailer out", () => {
    const byName = rank(saved);
    assert.deepEqual(byName.get("Arsenal Bio")?.disqualified_reasons, []);
    assert.ok(byName.get("Arsenal Bio")?.why.lifts.includes("Wants Biotech"));
    assert.deepEqual(byName.get("Quince")?.disqualified_reasons, ["Outside the industries they want"]);
  });

  it("an Avoid industry the AI found drops the job, though its labels never say so", () => {
    assert.equal(rank().has("Bitdeer"), true);
    assert.equal(rank(saved).has("Bitdeer"), false);
  });

  it("the judge's shortlist is drawn after the answers", () => {
    const names = (industryAnswers?: CompanyIndustryAnswers) =>
      mpcJudgeShortlist({ profile: biotech, jobs, stages, industryAnswers }).map((item) => item.job.company_name);
    assert.deepEqual(names(), []);
    assert.deepEqual(names(saved), ["Arsenal Bio"]);
  });

  it("reads each company once, the ones with the most postings first", () => {
    const targets = mpcIndustryCheckTargets([
      quince,
      arsenal,
      posting({ ...arsenal, title: "Controller", warehouse_job_id: "a2" }),
      posting({ company_name: "No Domain Co", company_domain: "", industries: [] }),
    ]);
    assert.deepEqual(targets.map((t) => t.key), ["arsenalbio.com", "quince.com", "name:no domain co"]);
    assert.equal(mpcIndustryCompanyKey(posting({ company_domain: "WWW.Acme.com" })), "acme.com");
  });
});

describe("Can disqualify vs Preference only (industry, stage, size, work model)", () => {
  const inferred = (value: unknown) => ({ value, state: "inferred" as const, evidence: "Six years at Genentech", source: "resume" });
  const job: MpcMatchJob = {
    title: "Director of Finance",
    company_name: "Bigco",
    work_model: "onsite",
    experience_level: "",
    industries: ["Banking"],
    company_size: "5001-10000",
    stage: "public",
  };
  const wants = (state: "stated" | "inferred") => {
    const f = state === "stated" ? known : inferred;
    return { industries: f(["Biotech"]), stages: f(["series_b"]), company_sizes: f(["51-200"]), work_model: f(["remote"]) };
  };
  const ALL = ["industry", "company_size", "stage", "work_model"] as const;
  const FIELD = { industry: "industries_open", company_size: "company_sizes_open", stage: "stages_open", work_model: "work_model_open" } as const;
  const REASON = {
    industry: "Outside the industries they want",
    company_size: "Not the company size they want",
    stage: "Prefers other stages than Public",
    work_model: "Not the work model they want",
  } as const;
  const setAll = (profile: ReturnType<typeof normalizeMpcCandidateProfile>, answer: "yes" | "no") =>
    ALL.reduce((p, id) => applyMpcAnswer(p, FIELD[id], answer), profile);
  // Remote-only drops an on-site job outright; use a job with no work model to see the reasons.
  const reasons = (profile: ReturnType<typeof normalizeMpcCandidateProfile>) => {
    const unknownWork = { ...job, work_model: "" };
    return mpcPreferenceDisqualifyReasons(profile, checkMpcMatch(profile, unknownWork), unknownWork);
  };

  it("stated, left at the default: every miss disqualifies, and the switch says so", () => {
    const profile = normalizeMpcCandidateProfile({ wants: wants("stated") });
    for (const id of ALL) assert.equal(mpcCriterionCanDisqualify(profile, id), true, id);
    assert.deepEqual(reasons(profile), [REASON.industry, REASON.company_size, REASON.stage]);
    assert.equal(checkMpcMatch(profile, job).dropped, "remote only");
  });

  it("stated, Preference only: no miss disqualifies or counts against it; a hit still lifts", () => {
    const profile = setAll(normalizeMpcCandidateProfile({ wants: wants("stated") }), "yes");
    for (const id of ALL) assert.equal(mpcCriterionCanDisqualify(profile, id), false, id);
    assert.deepEqual(reasons(profile), []);
    assert.equal(checkMpcMatch(profile, job).keep, true, "remote-only no longer drops an on-site job");
    const miss = scoreMpcMatch(profile, job, checkMpcMatch(profile, job));
    assert.ok(!miss.why.risks.some((risk) => Object.values(REASON).includes(risk as never)));
    const hitJob = { ...job, industries: ["Biotechnology Research"] };
    assert.ok(scoreMpcMatch(profile, hitJob, checkMpcMatch(profile, hitJob)).fit > miss.fit);
  });

  it("inferred, left at the default: a miss only ranks lower, and the switch shows Preference only", () => {
    const profile = normalizeMpcCandidateProfile({ wants: wants("inferred") });
    for (const id of ALL) assert.equal(mpcCriterionCanDisqualify(profile, id), false, id);
    assert.deepEqual(reasons(profile), []);
    assert.equal(checkMpcMatch(profile, job).keep, true);
  });

  it("inferred, set to Can disqualify by the recruiter: every miss disqualifies", () => {
    const profile = setAll(normalizeMpcCandidateProfile({ wants: wants("inferred") }), "no");
    for (const id of ALL) assert.equal(mpcCriterionCanDisqualify(profile, id), true, id);
    assert.deepEqual(reasons(profile), [REASON.industry, REASON.company_size, REASON.stage]);
    assert.equal(checkMpcMatch(profile, job).dropped, "remote only");
  });

  it("one switch at a time: only that criterion changes", () => {
    const profile = applyMpcAnswer(normalizeMpcCandidateProfile({ wants: wants("stated") }), "industries_open", "yes");
    assert.deepEqual(reasons(profile), [REASON.company_size, REASON.stage]);
  });

  it("the AI only checks industries that can disqualify, plus Avoid", () => {
    const strict = normalizeMpcCandidateProfile({ wants: { industries: known(["Biotech"]), industries_avoid: known(["Crypto"]) } });
    assert.deepEqual(mpcIndustriesForAiCheck(strict).all, ["Biotech", "Crypto"]);
    const preference = applyMpcAnswer(strict, "industries_open", "yes");
    assert.deepEqual(mpcIndustriesForAiCheck(preference).all, ["Crypto"]);
    assert.deepEqual(mpcIndustriesForAiCheck(normalizeMpcCandidateProfile({ wants: { industries: inferred(["Biotech"]) } })).all, []);
  });

});
