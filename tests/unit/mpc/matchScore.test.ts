import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { checkMpcMatch, type MpcMatchJob } from "@/lib/mpc/matchFilter";
import {
  finalizeMpcFit,
  MPC_NEUTRAL_FIT,
  MPC_SPECULATIVE_FIT_CAP,
  labelForFit,
  roleTitleCoverage,
  scoreMpcMatch,
} from "@/lib/mpc/matchScore";

const known = (value: unknown) => ({ value, state: "known", evidence: "quote", source: "transcript" });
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

function score(profileInput: Record<string, unknown>, jobInput: Partial<MpcMatchJob> = {}) {
  const profile = normalizeMpcCandidateProfile(profileInput);
  const j = job(jobInput);
  return scoreMpcMatch(profile, j, checkMpcMatch(profile, j));
}

describe("roleTitleCoverage", () => {
  it("matches wanted roles regardless of word order, seniority words and abbreviations", () => {
    assert.equal(roleTitleCoverage("Senior Enterprise Account Executive", ["Account Executive - Enterprise"]).coverage, 1);
    assert.equal(roleTitleCoverage("Enterprise AE", ["Enterprise Account Executive"]).coverage, 1);
    assert.equal(roleTitleCoverage("Enterprise Account Executive", ["Account Executive - Mid-Market"]).coverage, 0.5);
    assert.equal(roleTitleCoverage("Healthcare Sales-Hybrid", ["Account Executive"]).coverage, 0);
  });
});

describe("scoreMpcMatch", () => {
  it("stays neutral when nothing is known", () => {
    const result = score({});
    assert.equal(result.fit, MPC_NEUTRAL_FIT);
    assert.deepEqual(result.why.lifts, []);
    assert.deepEqual(result.why.risks, []);
    assert.ok(result.why.open.includes("Confirm which roles they want"));
  });

  it("lifts a title they asked for at their level, and says why", () => {
    const result = score(
      { wants: { roles: known(["Enterprise Account Executive"]) }, level: known("senior") },
      { title: "Senior Enterprise Account Executive" }
    );
    assert.ok(result.fit >= 75, `fit ${result.fit}`);
    assert.equal(result.label, "Strong match");
    assert.deepEqual(result.why.lifts.slice(0, 2), ["Title matches a role they want", "Senior IC level, same as now"]);
  });

  it("marks a title they didn't ask for as a risk", () => {
    const result = score({ wants: { roles: known(["Account Executive"]) } }, { title: "Healthcare Sales-Hybrid" });
    assert.ok(result.fit < MPC_NEUTRAL_FIT);
    assert.deepEqual(result.why.risks, ["Not a title they asked for"]);
  });

  it("counts an inferred fact for less than a known one", () => {
    const knownFit = score({ wants: { roles: known(["Account Executive"]) } }).fit;
    const inferredFit = score({ wants: { roles: inferred(["Account Executive"]) } }).fit;
    assert.ok(knownFit > inferredFit && inferredFit > MPC_NEUTRAL_FIT);
  });

  it("lowers, but doesn't cap, a match at a stage they've said they don't want", () => {
    const profile = { wants: { roles: known(["Account Executive"]), stages: known(["seed"]) } };
    const wanted = score(profile, { stage: "seed" });
    const unwanted = score(profile, { stage: "public" });
    assert.equal(wanted.fit, MPC_NEUTRAL_FIT + 25 + 8);
    assert.equal(unwanted.fit, MPC_NEUTRAL_FIT + 25 - 8);
    assert.deepEqual(unwanted.why.risks, ["Prefers other stages than Public"]);
  });

  it("caps a strong title match that is a known step down", () => {
    const result = score(
      { wants: { roles: known(["Account Executive"]) }, level: known("senior") },
      { title: "Account Executive II", stage: "series_b" }
    );
    assert.ok(result.fit <= 65, `fit ${result.fit}`);
  });

  it("credits the same setting before: stage and industry from their history", () => {
    const result = score(
      {
        experience: [{ title: "AE", company: "Lattice", stage: known("series_c_plus"), industry: "Human Resources Software" }],
      },
      { stage: "series_c_plus", industries: ["Human Resources"] }
    );
    assert.deepEqual(result.why.lifts, ["Has worked at a Series C+ company", "Human Resources background"]);
  });

  it("names the industry that actually matched, not the job's first one", () => {
    const result = score(
      { domains: [{ name: "Healthcare operations", evidence: "resume" }] },
      { industries: ["Software Development", "Hospitals and Health Care"] }
    );
    assert.deepEqual(result.why.lifts, ["Hospitals and Health Care background"]);
  });

  it("flags an unexplained step down, but not one they gave a reason for", () => {
    const down = score({ level: known("senior") }, { title: "Account Executive II" });
    assert.deepEqual(down.why.risks, ["A step down"]);
    const okDown = score(
      { level: known("senior"), move: { step_down_reason: known("Wants to be hands-on again") } },
      { title: "Account Executive II" }
    );
    assert.deepEqual(okDown.why.risks, []);
  });

  it("asks to confirm an inferred level before calling it strong", () => {
    const result = score(
      { wants: { roles: known(["Enterprise Account Executive"]) }, level: inferred("senior") },
      { title: "Senior Enterprise Account Executive" }
    );
    assert.ok(result.why.open.includes("Confirm seniority — we inferred it"));
    assert.notEqual(result.label, "Strong match");
  });

  it("takes industry and size misses off the top so a loaded match cannot stay at 100", () => {
    const result = score(
      {
        wants: {
          roles: known(["Enterprise Account Executive"]),
          industries: known(["SaaS"]),
          company_sizes: known(["51-200"]),
          stages: known(["series_b"]),
        },
        level: known("senior"),
        experience: [{ title: "AE", company: "Lattice", stage: known("series_b"), industry: "SaaS" }],
      },
      {
        title: "Senior Enterprise Account Executive",
        stage: "series_b",
        industries: ["Staffing and Recruiting"],
        company_size: "10001+",
      }
    );
    assert.ok(result.fit <= 74, `fit ${result.fit}`);
    assert.notEqual(result.label, "Strong match");
    assert.ok(result.why.risks.includes("Outside the industries they want"));
    assert.ok(result.why.risks.includes("Not the company size they want"));
  });
});

describe("pay against their floor", () => {
  const floor = { logistics: { salary_floor: known({ amount: 150000, currency: "USD", period: "year" }) } };
  const band = (min: number, max: number) => ({ terms: { pay: { min, max, currency: "USD", period: "year" as const }, flags: [] } });

  it("lifts a band above the floor and flags one that tops out under it", () => {
    assert.ok(score(floor, band(160000, 190000)).why.lifts.includes("Pays above their floor"));
    assert.ok(score(floor, band(110000, 120000)).why.risks.includes("Pay tops out under their floor"));
    assert.ok(score(floor, band(120000, 145000)).why.risks.includes("Pay tops out just under their floor"));
  });

  it("no band or no floor changes nothing", () => {
    assert.equal(score(floor).fit, MPC_NEUTRAL_FIT);
    assert.equal(score({}, band(110000, 120000)).fit, MPC_NEUTRAL_FIT);
  });
});

describe("visa sponsorship", () => {
  const needsVisa = { logistics: { needs_sponsorship: known(true) }, wants: { roles: known(["Backend Engineer"]) } };
  const engineer = (terms: MpcMatchJob["terms"]) => ({ title: "Backend Engineer", terms });
  const h1b = (recent: number, last_year: number | null, categories: Array<{ title: string; count: number }> = []) => ({
    recent,
    last_year,
    categories,
  });

  it("ranks a posting that offers sponsorship above a silent regular sponsor, above no record", () => {
    const offered = score(needsVisa, engineer({ pay: null, flags: [], perks: ["sponsors"] }));
    const filer = score(needsVisa, engineer({ pay: null, flags: [], h1b: h1b(186, 2026) }));
    const none = score(needsVisa, engineer({ pay: null, flags: [], h1b: h1b(0, null) }));
    assert.ok(offered.why.lifts.includes("Posting offers visa sponsorship"));
    assert.ok(filer.why.lifts.includes("Sponsors visas: 186 H-1B filings in the last two years"));
    assert.ok(none.why.risks.includes("No H-1B filings on record"));
    assert.ok(offered.fit >= filer.fit && filer.fit > none.fit, `${offered.fit} ${filer.fit} ${none.fit}`);
  });

  it("lifts a little more when the company files H-1Bs for their kind of role", () => {
    const sameCategory = score(
      needsVisa,
      engineer({ pay: null, flags: [], h1b: h1b(12, 2026, [{ title: "Engineering and Development", count: 40 }]) })
    );
    const otherCategory = score(needsVisa, engineer({ pay: null, flags: [], h1b: h1b(12, 2026, [{ title: "Sales", count: 40 }]) }));
    assert.ok(
      sameCategory.why.lifts.includes("12 H-1B filings in the last two years, some for Engineering and Development roles"),
      sameCategory.why.lifts.join(" | ")
    );
    assert.ok(sameCategory.fit > otherCategory.fit);
  });

  it("asks to confirm sponsorship when nothing says either way, and not when it's settled", () => {
    assert.ok(score(needsVisa, engineer({ pay: null, flags: [] })).why.open.includes("Confirm they sponsor visas"));
    assert.ok(score(needsVisa, engineer({ pay: null, flags: [], h1b: h1b(0, 2019) })).why.open.includes("Confirm they sponsor visas"));
    assert.ok(!score(needsVisa, engineer({ pay: null, flags: [], h1b: h1b(40, 2026) })).why.open.includes("Confirm they sponsor visas"));
    assert.ok(!score(needsVisa, engineer({ pay: null, flags: [], perks: ["sponsors"] })).why.open.includes("Confirm they sponsor visas"));
  });

  it("ranks an inferred visa need down on a refusing posting instead of dropping it", () => {
    const guessed = { ...needsVisa, logistics: { needs_sponsorship: inferred(true) } };
    const refusing = score(guessed, engineer({ pay: null, flags: ["no_sponsorship"] }));
    const silent = score(guessed, engineer({ pay: null, flags: [] }));
    assert.ok(refusing.why.risks.includes("Posting says no visa sponsorship"));
    assert.ok(refusing.fit < silent.fit);
  });

  it("changes nothing for a candidate with right to work, or an unknown visa need", () => {
    const roles = { wants: { roles: known(["Backend Engineer"]) } };
    const rightToWork = { ...roles, logistics: { needs_sponsorship: known(false) } };
    const base = score(roles, engineer({ pay: null, flags: [] })).fit;
    assert.equal(score(rightToWork, engineer({ pay: null, flags: [], h1b: h1b(0, null) })).fit, base);
    assert.equal(score(roles, engineer({ pay: null, flags: [], perks: ["sponsors"], h1b: h1b(0, null) })).fit, base);
    assert.ok(!score(roles, engineer({ pay: null, flags: [] })).why.open.includes("Confirm they sponsor visas"));
  });
});

describe("relocation help", () => {
  it("lifts a posting that helps with relocation only for someone open to moving", () => {
    const terms = { pay: null, flags: [], perks: ["relocation" as const] };
    assert.ok(score({ wants: { relocate: known(true) } }, { terms }).why.lifts.includes("Offers relocation help"));
    assert.ok(!score({ wants: { relocate: known(false) } }, { terms }).why.lifts.includes("Offers relocation help"));
    assert.ok(!score({}, { terms }).why.lifts.includes("Offers relocation help"));
  });
});

describe("speculative matches", () => {
  it("counts an assumed title and level but doesn't show them as reasons", () => {
    const profile = {
      wants: { roles: known(["Platform Engineer"]), company_sizes: known(["51-200"]) },
      level: known("senior"),
    };
    const assumed = score(profile, { title: "Platform Engineer", job_url: "", title_assumed: true, company_size: "51-200" });
    const read = score(profile, { title: "Platform Engineer", job_url: "", company_size: "51-200" });
    assert.equal(assumed.fit, read.fit);
    assert.ok(read.why.lifts.includes("Title matches a role they want"));
    assert.ok(!assumed.why.lifts.includes("Title matches a role they want"));
    assert.ok(!assumed.why.lifts.some((lift) => /level, same as now/.test(lift)));
    assert.deepEqual(assumed.why.lifts, ["Company size they want"]);
  });

  it("separates speculative companies by what's known about them instead of all reading 74", () => {
    const profile = {
      wants: { roles: known(["Platform Engineer"]), company_sizes: known(["51-200"]), stages: known(["series_b"]) },
      level: known("senior"),
    };
    const bare = score(profile, { title: "Platform Engineer", job_url: "", title_assumed: true });
    const fits = score(profile, {
      title: "Platform Engineer",
      job_url: "",
      title_assumed: true,
      company_size: "51-200",
      stage: "series_b",
    });
    assert.ok(fits.fit > bare.fit, `${fits.fit} vs ${bare.fit}`);
    assert.ok(fits.fit <= MPC_SPECULATIVE_FIT_CAP);
  });

  it("caps a no-JD lead at Possible match even when the rest is strong", () => {
    const result = score(
      { wants: { roles: known(["Enterprise Account Executive"]) }, level: known("senior") },
      { title: "Senior Enterprise Account Executive", job_url: "" }
    );
    assert.ok(result.fit <= MPC_SPECULATIVE_FIT_CAP, `fit ${result.fit}`);
    assert.notEqual(result.label, "Strong match");
    assert.ok(result.why.open.includes("No job description yet"));
  });

  it("does not treat an omitted job_url as speculative", () => {
    const result = score(
      { wants: { roles: known(["Enterprise Account Executive"]) }, level: known("senior") },
      { title: "Senior Enterprise Account Executive" }
    );
    assert.equal(result.label, "Strong match");
  });
});

describe("finalizeMpcFit", () => {
  /** The pre-soft-ceiling formula: misses after a hard 100, then a hard cap. */
  const hardFit = (plus: number, minus: number, cap = 100) =>
    Math.max(0, Math.min(cap, Math.round(Math.min(100, plus) - minus)));
  const band = (fit: number) => (fit >= 75 ? 3 : fit >= 60 ? 2 : fit >= 55 ? 1 : 0);

  it("takes misses off after the 100 ceiling so they still count", () => {
    assert.equal(finalizeMpcFit(120, 13), 87);
    assert.equal(finalizeMpcFit(60, 0), 60);
    assert.ok(finalizeMpcFit(200, 4) < 100);
    assert.ok(finalizeMpcFit(120, 13) < finalizeMpcFit(120, 0));
  });

  it("bends a cap instead of clipping, so capped matches stay apart (all-74 regression)", () => {
    const capped = [70, 80, 90, 100].map((plus) => finalizeMpcFit(plus, 0, 74));
    assert.ok(capped.every((fit) => fit >= 60 && fit < 74), capped.join(","));
    for (let i = 1; i < capped.length; i += 1) assert.ok(capped[i]! > capped[i - 1]!, capped.join(","));
    // Past 100 the lifts still order matches, a little, without reaching the cap.
    assert.ok(finalizeMpcFit(160, 0, 74) >= finalizeMpcFit(100, 0, 74));
    assert.ok(finalizeMpcFit(160, 0, 74) <= 74);
  });

  it("never moves a match across Long shot / Possible / Disqualified-below-60 / Strong, and never lifts it", () => {
    for (const cap of [100, 74, 65, 35]) {
      for (let plus = 0; plus <= 220; plus += 1) {
        for (let minus = 0; minus <= 90; minus += 1) {
          const before = hardFit(plus, minus, cap);
          const after = finalizeMpcFit(plus, minus, cap);
          assert.ok(after <= before, `cap ${cap} plus ${plus} minus ${minus}: ${after} > ${before}`);
          assert.equal(band(after), band(before), `cap ${cap} plus ${plus} minus ${minus}: ${before} -> ${after}`);
        }
      }
    }
  });
});

describe("labelForFit", () => {
  it("needs high fit and nothing to confirm for a strong match", () => {
    assert.equal(labelForFit(80, 0), "Strong match");
    assert.equal(labelForFit(80, 1), "Possible match · needs info");
    assert.equal(labelForFit(60, 0), "Possible match");
    assert.equal(labelForFit(40, 0), "Long shot");
  });
});
