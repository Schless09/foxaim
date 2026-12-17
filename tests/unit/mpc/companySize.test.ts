import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { matchesCompanySizeFilter } from "@/lib/mpc/shared/company-sizes";
import { mpcAgreedCompanySize, mpcCompanySizeMissIsClear, mpcResolveCompanySize } from "@/lib/mpc/companySize";

// Warehouse records as they were for a real 1-200 candidate's search (Nov 2026).
describe("mpcResolveCompanySize: big companies stay out, no one is wrongly disqualified", () => {
  it("ignores self-employed stubs: hp.com is 10001+, not 1-10", () => {
    const hp = [
      { name: "HP", company_size: "10001+" },
      { name: "HP", company_size: "10001+" },
      { name: "HP", company_size: "1-10", ipo_status: "self-employed" },
      { name: "HP", company_size: "10001+", ipo_status: "ipo" },
      { name: "HP", company_size: "1-10", ipo_status: "self-employed" },
    ];
    assert.equal(mpcResolveCompanySize(hp, ["HP"]), "10001+");
  });

  it("ignores another company that gave the same website (google.com's 11-50 is Sahyadri Engineering)", () => {
    const google = [
      { name: "SAHYADRI ENGINEERING", company_size: "11-50" },
      { name: "Google", company_size: "10001+" },
    ];
    assert.equal(mpcResolveCompanySize(google, ["Google"]), "10001+");
    assert.equal(mpcResolveCompanySize([{ name: "HP Inc.", company_size: "10001+" }], ["HP"]), "10001+", "suffixes still match");
  });

  it("records of the company itself that leave a gap are unknown, so they never disqualify", () => {
    const pinterest = [
      { name: "Pinterest", company_size: "10001+" },
      { name: "Pinterest", company_size: "11-50" },
    ];
    assert.equal(mpcResolveCompanySize(pinterest, ["Pinterest"]), "");
    const oscar = [
      { name: "Oscar Health", company_size: "1001-5000" },
      { name: "Oscar Health", company_size: "51-100" },
    ];
    assert.equal(mpcResolveCompanySize(oscar, ["Oscar Health"]), "");
  });

  it("records whose ranges join become one range, a miss only when all of it is outside the want", () => {
    const fireworks = [
      { name: "Fireworks AI", company_size: "51-100" },
      { name: "Fireworks AI", company_size: "51-200" },
      { name: "Fireworks AI", company_size: "51-100" },
    ];
    const size = mpcResolveCompanySize(fireworks, ["Fireworks AI"]);
    assert.equal(size, "51-200");
    assert.ok(matchesCompanySizeFilter(["1-10", "11-50", "51-200"], size), "fits 1-200");
    assert.ok(!matchesCompanySizeFilter(["201-500"], size), "both records say under 201");
    const teradyne = mpcResolveCompanySize(
      [{ name: "Teradyne", company_size: "5001-10000" }, { name: "Teradyne", company_size: "1001-5000" }],
      ["Teradyne"]
    );
    assert.equal(teradyne, "1001-10000");
    assert.ok(matchesCompanySizeFilter(["1001-5000"], teradyne), "a 1001-5000 want isn't wrongly disqualified");
    assert.ok(!matchesCompanySizeFilter(["1-10", "11-50", "51-200"], teradyne));
  });

  it("a domain with no record of the company's name isn't theirs: unknown (Pinterest posted with forms.gle)", () => {
    assert.equal(mpcResolveCompanySize([{ name: "Tiny Forms Co", company_size: "1-10" }], ["Pinterest"]), "");
    assert.equal(mpcResolveCompanySize([{ name: "Andreessen Horowitz", company_size: "11-50" }], ["a16z"]), "");
    assert.equal(mpcResolveCompanySize([{ name: "a16z", company_size: "11-50" }], ["a16z", "Andreessen Horowitz"]), "11-50");
  });

  it("finds the company itself among a shared domain's many companies (linkedin.com)", () => {
    const linkedin = [
      { name: "Acme Widgets", company_size: "51-200" },
      { name: "Some Consultancy", company_size: "1-10" },
      { name: "LinkedIn", company_size: "10001+" },
    ];
    assert.equal(mpcResolveCompanySize(linkedin, ["LinkedIn"]), "10001+");
  });

  it("records already picked by name (People Moves) just need to agree", () => {
    assert.equal(mpcResolveCompanySize([{ company_size: "10001+" }, { company_size: "10001+" }]), "10001+");
    assert.equal(mpcResolveCompanySize([{ company_size: "11-50" }, { company_size: "10001+" }]), "");
  });

  it("uses stubs only when nothing else is there, and reads nothing as nothing", () => {
    assert.equal(mpcResolveCompanySize([{ name: "Solo", company_size: "1-10", ipo_status: "self-employed" }], ["Solo"]), "1-10");
    assert.equal(mpcResolveCompanySize([], ["X"]), "");
    assert.equal(mpcResolveCompanySize([{ company_size: "" }, { company_size: null }]), "");
  });
});

describe("mpcAgreedCompanySize", () => {
  it("one size, a joined range, or unknown across a gap; open-ended ranges stay open", () => {
    assert.equal(mpcAgreedCompanySize(["201-500", "201-500"]), "201-500");
    assert.equal(mpcAgreedCompanySize(["251-500", "501-1000"]), "251-1000");
    assert.equal(mpcAgreedCompanySize(["5001-10000", "10001+"]), "5001+");
    assert.equal(mpcAgreedCompanySize(["11-50", "10001+"]), "");
    assert.equal(mpcAgreedCompanySize(["", "not a size", "51-200"]), "51-200");
  });
});

describe("mpcCompanySizeMissIsClear: only far-off sizes disqualify", () => {
  const startups = ["1-10", "11-50", "51-200"];

  it("big companies against a 1-200 want are clear misses (Apple, HP, Figma-sized)", () => {
    assert.ok(mpcCompanySizeMissIsClear(startups, "10001+"));
    assert.ok(mpcCompanySizeMissIsClear(startups, "1001-5000"));
    assert.ok(mpcCompanySizeMissIsClear(startups, "501-1000"));
  });

  it("one band over is a near miss: stays qualified, ranked lower", () => {
    assert.ok(!mpcCompanySizeMissIsClear(startups, "201-500"));
    assert.ok(!mpcCompanySizeMissIsClear(startups, "251-500"));
  });

  it("smaller than wanted needs a big gap, since stub records understate headcount (Substack listed 1-10)", () => {
    assert.ok(!mpcCompanySizeMissIsClear(["51-200"], "1-10"));
    assert.ok(!mpcCompanySizeMissIsClear(["501-1000"], "51-200"));
    assert.ok(mpcCompanySizeMissIsClear(["501-1000"], "1-10"));
    assert.ok(mpcCompanySizeMissIsClear(["1001-5000", "5001-10000", "10001+"], "11-50"));
  });

  it("unknown, unreadable or fitting sizes are never a clear miss", () => {
    assert.ok(!mpcCompanySizeMissIsClear(startups, ""));
    assert.ok(!mpcCompanySizeMissIsClear(startups, "lots"));
    assert.ok(!mpcCompanySizeMissIsClear(startups, "51-200"));
    assert.ok(!mpcCompanySizeMissIsClear([], "10001+"));
  });
});
