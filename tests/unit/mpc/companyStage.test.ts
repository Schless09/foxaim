import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  mpcStageFromCompanyFacts,
  mpcStageFromFundingStageLabel,
  mpcStageFromRoundType,
  resolveMpcCompanyStage,
} from "@/lib/mpc/companyStage";

const now = new Date("2026-11-04T00:00:00Z");

describe("mpcStageFromRoundType", () => {
  it("maps the funding feed's round tokens", () => {
    assert.equal(mpcStageFromRoundType("pre_seed"), "pre_seed");
    assert.equal(mpcStageFromRoundType("seed"), "seed");
    assert.equal(mpcStageFromRoundType("series_a"), "series_a");
    assert.equal(mpcStageFromRoundType("series_e"), "series_c_plus");
    assert.equal(mpcStageFromRoundType("growth"), "late_private");
    assert.equal(mpcStageFromRoundType("ipo"), "public");
  });

  it("leaves rounds that don't say a stage unknown", () => {
    for (const round of ["bridge", "extension", "debt", "grant", "acquisition", "series_unknown", "", null]) {
      assert.equal(mpcStageFromRoundType(round), null, String(round));
    }
  });
});

describe("mpcStageFromFundingStageLabel", () => {
  it("normalizes mixed warehouse labels", () => {
    assert.equal(mpcStageFromFundingStageLabel("Series A"), "series_a");
    assert.equal(mpcStageFromFundingStageLabel("Pre-Seed"), "pre_seed");
    assert.equal(mpcStageFromFundingStageLabel("Late Stage"), "late_private");
    assert.equal(mpcStageFromFundingStageLabel("Public Company"), "public");
    assert.equal(mpcStageFromFundingStageLabel("Early Stage"), null);
    assert.equal(mpcStageFromFundingStageLabel("Grant - East Central University"), null);
  });
});

describe("resolveMpcCompanyStage", () => {
  it("a recent round is known, with its date as evidence", () => {
    const stage = resolveMpcCompanyStage({
      latestRound: { round_type: "series_b", announced_at: "2026-08-01" },
      company: { funding_stage: "Seed" },
      now,
    });
    assert.equal(stage.stage, "series_b");
    assert.equal(stage.state, "known");
    assert.equal(stage.source, "funding_feed");
    assert.equal(stage.as_of, "2026-08-01");
  });

  it("an old round falls through to company data, then unknown", () => {
    const old = { round_type: "seed", announced_at: "2019-01-01" };
    assert.equal(resolveMpcCompanyStage({ latestRound: old, company: null, now }).stage, null);
    assert.equal(
      resolveMpcCompanyStage({ latestRound: old, company: { funding_stage: "Series C" }, now }).stage,
      "series_c_plus"
    );
  });

  it("public listing and agency flags beat a private round", () => {
    const round = { round_type: "series_a", announced_at: "2026-06-01" };
    assert.equal(resolveMpcCompanyStage({ latestRound: round, company: { ipo_status: "public" }, now }).stage, "public");
    assert.equal(resolveMpcCompanyStage({ latestRound: round, company: { is_agency: true }, now }).stage, "agency");
  });

  it("reads the warehouse's ipo listing and post-IPO labels as public", () => {
    const abbvie = { ipo_status: "ipo", funding_stage: "Late Stage", company_size: "1001-5000" };
    assert.equal(mpcStageFromCompanyFacts(abbvie).stage, "public");
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "ipo", company_size: "1001-5000" }).stage, "public");
    assert.equal(mpcStageFromCompanyFacts({ funding_stage: "Post-IPO Debt - Dover" }).stage, "public");
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "private", company_size: "1001-5000" }).stage, "large_private");
  });

  it("big unlisted companies with no funding on record are inferred large private", () => {
    const stage = mpcStageFromCompanyFacts({ ipo_status: "private", company_size: "1001-5000" });
    assert.equal(stage.stage, "large_private");
    assert.equal(stage.state, "inferred");
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "private", company_size: "51-200" }).stage, null);
  });

  it("a big company with a blank listing stays unknown (it may be public)", () => {
    assert.equal(mpcStageFromCompanyFacts({ company_size: "5001-10000" }).stage, null);
  });

  it("government and nonprofit listings", () => {
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "government", company_size: "10001+" }).stage, "public_sector");
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "nonprofit", company_size: "10001+" }).stage, "nonprofit");
    assert.equal(mpcStageFromCompanyFacts({ ipo_status: "educational", company_size: "10001+" }).stage, null);
  });

  it("nothing on record is unknown", () => {
    const stage = resolveMpcCompanyStage({ latestRound: null, company: {}, now });
    assert.deepEqual([stage.stage, stage.state], [null, "unknown"]);
  });
});
