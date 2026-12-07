import { describe, expect, it } from "vitest";
import { fundingStage, latestRounds, mapFundingCompany, mapJoboCompany, sizeBand } from "@/lib/companies/normalize";

describe("sizeBand", () => {
  it("places Wilbur's mixed ranges by their lower bound", () => {
    expect(sizeBand("11-50")).toBe("11-50");
    expect(sizeBand("51-100")).toBe("51-200");
    expect(sizeBand("101-250")).toBe("51-200");
    expect(sizeBand("251-500")).toBe("201-500");
    expect(sizeBand("10001+")).toBe("10001+");
    expect(sizeBand("1,001-5,000")).toBe("1001-5000");
  });
  it("reads plain counts and prefers an exact employee count", () => {
    expect(sizeBand("44")).toBe("11-50");
    expect(sizeBand("0")).toBe("1-10");
    expect(sizeBand("11-50", 267)).toBe("201-500");
    expect(sizeBand(null)).toBeNull();
    expect(sizeBand("unknown")).toBeNull();
  });
});

describe("fundingStage", () => {
  it("groups stages and prefers a real stage over debt or grants", () => {
    expect(fundingStage("series_f")).toBe("series_d_plus");
    expect(fundingStage("angel")).toBe("seed");
    expect(fundingStage("post_ipo_equity")).toBe("public");
    expect(fundingStage("debt", "series_b")).toBe("series_b");
    expect(fundingStage("debt", null)).toBe("other");
    expect(fundingStage("undisclosed")).toBeNull();
    expect(fundingStage(null, undefined)).toBeNull();
  });
});

describe("Wilbur row mapping", () => {
  const now = "2026-12-04T00:00:00.000Z";
  it("maps jobo companies", () => {
    const row = mapJoboCompany(
      {
        id: "443d6f5b-262c-454a-8406-e5e6c523994c", name: "Intellect", domain: null, website: "https://www.intellect.co/about",
        linkedin_url: "https://linkedin.com/company/intellecthq", company_size: "251-500", funding_stage_norm: "debt",
        last_funding_round_type_norm: "series_a", industries: ["Training", ""], headquarters_location: "Singapore",
        country_code: "SG", is_agency: false, canonical_company_id: "abc",
      },
      now,
    );
    expect(row).toMatchObject({
      id: "jobo:443d6f5b-262c-454a-8406-e5e6c523994c", source: "jobo", domain: "intellect.co", size_band: "201-500",
      funding_stage: "series_a", industries: ["Training"], canonical_id: "jobo:abc", synced_at: now,
    });
    expect(mapJoboCompany({ id: "x", name: "" }, now)).toBeNull();
  });

  it("maps funding companies with their latest round", () => {
    const rounds = latestRounds([
      { company_id: "li:acme", round_type: "seed", amount_usd: 2_000_000, announced_at: "2025-01-01" },
      { company_id: "li:acme", round_type: null, amount_usd: 15_000_000, announced_at: "2026-05-01" },
      { company_id: "li:acme", round_type: "series_a", amount_usd: 10_000_000, announced_at: "2026-02-01" },
    ]);
    expect(rounds.get("li:acme")).toEqual({ type: "series_a", amount: 15_000_000, date: "2026-05-01" });
    const row = mapFundingCompany({ id: "li:acme", name: "Acme", domain: "acme.com", employee_count: 21, company_size: "11-50" }, rounds.get("li:acme"), now);
    expect(row).toMatchObject({ id: "funding:li:acme", source: "funding", size_band: "11-50", employee_count: 21, funding_stage: "series_a", last_round_date: "2026-05-01" });
  });
});
