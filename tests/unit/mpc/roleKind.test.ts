import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { checkMpcMatch, type MpcMatchJob } from "@/lib/mpc/matchFilter";
import { scoreMpcMatch } from "@/lib/mpc/matchScore";
import {
  mpcCandidateSalesKind,
  mpcJobSalesKind,
  mpcTitleIsSoftwareWork,
  mpcTitleNamesOtherRegion,
} from "@/lib/mpc/roleKind";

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
    location: "New York, New York",
    ...overrides,
  };
}

const softwareSeller = normalizeMpcCandidateProfile({
  current_title: "Enterprise Account Executive",
  level: inferred("senior"),
  wants: { roles: known(["Enterprise Account Executive"]), locations: known(["New York"]) },
  experience: [{ title: "Enterprise Account Executive", company: "Instabase", industry: "AI software" }],
});

const backendEngineer = normalizeMpcCandidateProfile({
  current_title: "Senior Software Engineer",
  level: known("senior"),
  wants: { roles: known(["Backend Engineer"]) },
});

const SOFTWARE = ["Software", "Custom Software & IT Services"];

describe("mpcJobSalesKind", () => {
  it("tells consumer, agency, software and other business sales apart", () => {
    assert.equal(mpcJobSalesKind({ title: "Membership Sales Advisor", company_name: "Primetime Fitness", industries: [] }), "consumer");
    assert.equal(mpcJobSalesKind({ title: "Automotive Sales Person - 3003", company_name: "BRAM Auto Group", industries: [] }), "consumer");
    assert.equal(
      mpcJobSalesKind({ title: "Public Relations Account Executive", company_name: "DCI", industries: ["Advertising & Marketing"] }),
      "agency"
    );
    assert.equal(
      mpcJobSalesKind({ title: "Account Executive, Beauty", company_name: "Azione PR", industries: ["Advertising & Marketing"] }),
      "agency"
    );
    assert.equal(
      mpcJobSalesKind({
        title: "Account Executive – Lifestyle Accessories",
        company_name: "Cole Haan",
        industries: ["Textiles & Apparel", "Sporting Goods", "Consumer Electronics & Computers Retail"],
      }),
      "consumer"
    );
    assert.equal(mpcJobSalesKind({ title: "Senior Enterprise Account Executive", company_name: "CHEQ", industries: SOFTWARE }), "software");
    assert.equal(
      mpcJobSalesKind({ title: "Territory Account Executive, Retail- North Jersey", company_name: "Toast", industries: SOFTWARE }),
      "software"
    );
    assert.equal(mpcJobSalesKind({ title: "Account Executive", company_name: "Mercury", industries: ["Banking"] }), "other_business");
    assert.equal(mpcJobSalesKind({ title: "Account Executive", company_name: "ADP", industries: [] }), null);
  });

  it("reads a software seller from their sales history only", () => {
    assert.equal(mpcCandidateSalesKind(softwareSeller), "software");
    assert.equal(mpcCandidateSalesKind(backendEngineer), null);
    const retailSeller = normalizeMpcCandidateProfile({
      experience: [{ title: "Account Executive", company: "Macy's", industry: "Retail" }],
    });
    assert.equal(mpcCandidateSalesKind(retailSeller), null);
  });
});

describe("mpcTitleIsSoftwareWork", () => {
  it("needs the title to name software work", () => {
    for (const title of [
      "Software Engineer (Java, Backend)",
      "Senior Software Development Engineer in Test (SDET)",
      "Technical Lead - Forward Deployed Engineering",
      "Senior .NET Developer - Information Technology",
      "SDK Integration Engineer",
      "Founding Engineer",
      "Engineering Manager",
      "Member of Technical Staff",
    ]) {
      assert.equal(mpcTitleIsSoftwareWork(title), true, title);
    }
    for (const title of [
      "General Engineer (Lead Engineer)",
      "Engineer IV",
      "Sr Engineer, Testing",
      "Manufacturing Integration Engineer (DPE)",
      "Utility, Sales, & Order Lead Engineer",
      "Network Engineering Lead (Senior)",
    ]) {
      assert.equal(mpcTitleIsSoftwareWork(title), false, title);
    }
  });
});

describe("mpcTitleNamesOtherRegion", () => {
  it("flags a title for a region the job isn't in and the candidate didn't ask for", () => {
    const other = (title: string, jobLocation: string, wantedLocations: string[] = []) =>
      mpcTitleNamesOtherRegion({ title, jobLocation, wantedLocations });
    assert.equal(other("Northern California Account Executive", "Maplewood, New Jersey"), true);
    assert.equal(other("Northern California Account Executive", "Maplewood, New Jersey", ["San Francisco, California"]), false);
    assert.equal(other("Territory Account Executive, Retail- North Jersey", "Passaic, New Jersey"), false);
    assert.equal(other("Outside A&D Sales Executive - New York", "New York, New York"), false);
    assert.equal(other("Sales Representative - Monmouth County NJ", "Elizabeth, New Jersey"), false);
    assert.equal(other("Account Executive", "Austin, Texas"), false);
  });
});

describe("checkMpcMatch kind of role", () => {
  it("drops consumer, agency, part-time and other-region sales for a software seller", () => {
    const dropped = (overrides: Partial<MpcMatchJob>) => checkMpcMatch(softwareSeller, job(overrides)).dropped;
    assert.equal(dropped({ title: "Membership Sales Advisor", industries: ["Fitness & Dance Facilities"] }), "consumer sales");
    assert.equal(dropped({ title: "Public Relations Account Executive" }), "agency account work");
    assert.equal(dropped({ title: "Part-Time Sales Coordinator" }), "part-time");
    assert.equal(
      dropped({ title: "Northern California Account Executive", location: "Maplewood, New Jersey" }),
      "title is for another region"
    );
    assert.equal(checkMpcMatch(softwareSeller, job({ title: "Senior Enterprise Account Executive", industries: SOFTWARE })).keep, true);
  });

  it("keeps consumer sales for sellers without a software background", () => {
    const thin = normalizeMpcCandidateProfile({ wants: { roles: known(["Account Executive"]) } });
    assert.equal(checkMpcMatch(thin, job({ title: "Membership Sales Advisor" })).keep, true);
  });

  it("drops engineering titles with no software work for a software engineer", () => {
    assert.equal(checkMpcMatch(backendEngineer, job({ title: "Engineer IV" })).dropped, "not software work");
    assert.equal(checkMpcMatch(backendEngineer, job({ title: "Software Engineer (Java, Backend)" })).keep, true);
  });
});

describe("scoreMpcMatch kind of sale", () => {
  it("ranks a software sale above the same role at a non-software business", () => {
    const score = (industries: string[]) => {
      const j = job({ title: "Enterprise Account Executive", industries });
      return scoreMpcMatch(softwareSeller, j, checkMpcMatch(softwareSeller, j));
    };
    const software = score(SOFTWARE);
    const banking = score(["Banking"]);
    assert.ok(software.fit > banking.fit);
    assert.ok(software.why.lifts.includes("Software sale, like before"));
    assert.ok(banking.why.risks.includes("Not a software company"));
  });
});
