import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { checkMpcMatch, type MpcMatchJob } from "@/lib/mpc/matchFilter";
import {
  compareMpcPriorityKey,
  compareMpcRanked,
  mpcCriterionFits,
  mpcMatchPriorityKey,
  mpcPreferenceDisqualifyReasons,
  normalizeMpcMatchPriority,
} from "@/lib/mpc/matchCriteria";

const known = (value: unknown) => ({ value, state: "known" as const, evidence: "quote", source: "transcript" });
const inferred = (value: unknown) => ({ value, state: "inferred" as const, evidence: "resume line", source: "resume" });

const profile = normalizeMpcCandidateProfile({
  wants: {
    roles: known(["Head of Marketing"]),
    industries: known(["health tech"]),
    company_sizes: known(["51-200"]),
    stages: known(["series_a", "series_b", "series_c_plus"]),
    work_model: known(["remote", "hybrid"]),
  },
  level: known("vp"),
});

function job(overrides: Partial<MpcMatchJob> = {}): MpcMatchJob {
  return {
    title: "Head of Marketing",
    company_name: "Acme",
    work_model: "remote",
    experience_level: "",
    industries: ["Hospitals and Health Care"],
    company_size: "51-200",
    stage: "series_b",
    ...overrides,
  };
}

describe("normalizeMpcMatchPriority", () => {
  it("keeps a recruiter order and fills in anything they left out", () => {
    assert.deepEqual(normalizeMpcMatchPriority(["stage", "industry", "stage", "bogus"]), [
      "stage",
      "industry",
      "role",
      "level",
      "company_size",
      "work_model",
      "compensation",
    ]);
  });
});

describe("mpcPreferenceDisqualifyReasons", () => {
  it("does not disqualify a job that hits their stated wants", () => {
    const check = checkMpcMatch(profile, job());
    assert.deepEqual(mpcPreferenceDisqualifyReasons(profile, check, job()), []);
  });

  it("keeps a miss on an inferred want qualified; it only ranks lower", () => {
    const guessed = normalizeMpcCandidateProfile({
      wants: {
        roles: known(["Head of Marketing"]),
        industries: inferred(["health tech"]),
        company_sizes: inferred(["51-200"]),
        stages: inferred(["series_a", "series_b"]),
        work_model: inferred(["remote"]),
      },
    });
    const miss = job({ industries: ["Staffing and Recruiting"], company_size: "10001+", stage: "public", work_model: "onsite" });
    const check = checkMpcMatch(guessed, miss);
    assert.equal(check.preferences.industry, "bad");
    assert.deepEqual(mpcPreferenceDisqualifyReasons(guessed, check, miss), []);
    assert.equal(mpcCriterionFits(guessed, miss, check).industry, "bad");
  });

  it("disqualifies nothing without a profile", () => {
    const miss = job({ industries: ["Staffing and Recruiting"] });
    assert.deepEqual(mpcPreferenceDisqualifyReasons(null, checkMpcMatch(profile, miss), miss), []);
  });

  it("disqualifies known industry and size misses so they leave the qualified list", () => {
    const miss = job({ industries: ["Staffing and Recruiting"], company_size: "10001+", stage: "public" });
    const reasons = mpcPreferenceDisqualifyReasons(profile, checkMpcMatch(profile, miss), miss);
    assert.ok(reasons.includes("Outside the industries they want"));
    assert.ok(reasons.includes("Not the company size they want"));
    assert.ok(reasons.includes("Prefers other stages than Public"));
  });
});

describe("match priority ranking", () => {
  it("reordering stage above industry changes which company ranks first", () => {
    // Inferred wants, so both misses stay qualified and the order decides between them.
    const guessed = normalizeMpcCandidateProfile({
      wants: {
        roles: known(["Head of Marketing"]),
        industries: inferred(["health tech"]),
        stages: inferred(["series_a", "series_b"]),
      },
    });
    const healthPublic = job({ company_name: "Public health", stage: "public", industries: ["Hospitals and Health Care"] });
    const seriesBStaffing = job({ company_name: "Staffing startup", stage: "series_b", industries: ["Staffing and Recruiting"] });
    const healthFits = mpcCriterionFits(guessed, healthPublic, checkMpcMatch(guessed, healthPublic));
    const stageFits = mpcCriterionFits(guessed, seriesBStaffing, checkMpcMatch(guessed, seriesBStaffing));
    for (const fits of [healthFits, stageFits]) {
      assert.equal(Object.values(fits).includes("bad"), true);
    }
    const byIndustry = compareMpcPriorityKey(
      mpcMatchPriorityKey(["industry", "stage"], healthFits),
      mpcMatchPriorityKey(["industry", "stage"], stageFits)
    );
    const byStage = compareMpcPriorityKey(
      mpcMatchPriorityKey(["stage", "industry"], healthFits),
      mpcMatchPriorityKey(["stage", "industry"], stageFits)
    );
    assert.ok(byIndustry < 0, "health-tech should win when industry is first");
    assert.ok(byStage > 0, "Series B should win when stage is first");
  });
});

describe("compareMpcRanked", () => {
  const better = [1, 1, 1];
  const worse = [1, 0, -1];

  it("never lifts a lower score band over a higher one, whatever the order", () => {
    const strong = { fit: 80, priority_key: worse };
    const longShot = { fit: 45, priority_key: better };
    assert.ok(compareMpcRanked(strong, longShot) < 0);
  });

  it("lets the recruiter order decide within a band, ahead of a few points of fit", () => {
    const higherFit = { fit: 74, priority_key: worse };
    const betterOrder = { fit: 60, priority_key: better };
    assert.ok(compareMpcRanked(betterOrder, higherFit) < 0);
  });

  it("falls back to fit when the order ties", () => {
    assert.ok(compareMpcRanked({ fit: 70, priority_key: better }, { fit: 60, priority_key: better }) < 0);
  });
});
