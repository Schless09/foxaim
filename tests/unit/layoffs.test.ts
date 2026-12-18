import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bayAreaCounty, cleanCompanyName, companyKey, isTechIndustry, mentionsBayArea } from "@/lib/layoffs/normalize";
import { columnIndex, excelDate } from "@/lib/layoffs/xlsx";
import { parseEddWarn } from "@/lib/layoffs/edd";
import { enrichFyiEvent, fyiSlug, mapFyiYear } from "@/lib/layoffs/layoffs-fyi";
import { dedupe, markTech } from "@/lib/layoffs/ingest";
import { groupLayoffs, type LayoffRow } from "@/lib/layoffs/group";
import { layoffsFor } from "@/lib/layoffs/wakes";
import type { Position } from "@/lib/intel/positions";

const fixture = readFileSync(path.resolve(import.meta.dirname, "../fixtures/edd-warn-sample.xlsx"));

describe("layoff company names", () => {
  it("cleans WARN filer names to the company", () => {
    expect(cleanCompanyName("Formagrid Inc. dba Airtable")).toBe("Airtable");
    expect(cleanCompanyName("Intel Corporation - SC-12")).toBe("Intel");
    expect(cleanCompanyName("Archer Aviation Inc. (10 Tasman Drive)")).toBe("Archer Aviation");
    expect(cleanCompanyName("Amazon - SF019")).toBe("Amazon");
    expect(cleanCompanyName("Oracle America, Inc.")).toBe("Oracle America");
  });

  it("keys match the same employer across WARN, layoffs.fyi and LinkedIn", () => {
    expect(companyKey("Cisco Systems, Inc.")).toBe(companyKey("Cisco"));
    expect(companyKey("Oracle America, Inc.")).toBe("oracle");
    expect(companyKey("Uber Technologies, Inc. - 1655 3rd Street")).toBe("uber");
    expect(companyKey("Intel Corporation, Inc. - SC-9")).toBe("intel");
    expect(companyKey("Formagrid Inc. dba Airtable")).toBe("airtable");
    expect(companyKey("AT&T")).toBe("atandt");
    // A generic word is kept when too little would be left.
    expect(companyKey("Box Labs")).toBe("box");
    expect(companyKey("X Labs")).toBe("xlabs");
    expect(companyKey("")).toBeNull();
  });

  it("knows Bay Area counties and places", () => {
    expect(bayAreaCounty("San Mateo County")).toBe("San Mateo");
    expect(bayAreaCounty("Los Angeles County")).toBeNull();
    expect(mentionsBayArea("Vanta is a Series B company based in the San Francisco Bay Area")).toBe(true);
    expect(mentionsBayArea("HQ: Mountain View, CA")).toBe(true);
    expect(mentionsBayArea("Dublin, Ireland")).toBe(false);
    expect(mentionsBayArea(null)).toBe(false);
  });

  it("counts NAICS 51 as tech, not 54 (biotech, law, consulting)", () => {
    expect(isTechIndustry("51 Information")).toBe(true);
    expect(isTechIndustry("54 Professional Scientific and Technical Services")).toBe(false);
    expect(isTechIndustry("31-33 Manufacturing")).toBe(false);
    expect(isTechIndustry(null)).toBe(false);
  });
});

describe("xlsx helpers", () => {
  it("reads column letters and Excel dates", () => {
    expect(columnIndex("A1")).toBe(0);
    expect(columnIndex("I9")).toBe(8);
    expect(columnIndex("AA3")).toBe(26);
    expect(excelDate(46374)).toBe("2026-12-18");
    expect(excelDate("12/16/2026")).toBe("2026-12-16");
    expect(excelDate("2026-07-01")).toBe("2026-07-01");
    expect(excelDate(null)).toBeNull();
  });
});

describe("California EDD WARN report", () => {
  it("parses the detailed sheet", () => {
    const events = parseEddWarn(fixture);
    expect(events).toHaveLength(5);
    const airtable = events.find((e) => e.company === "Airtable")!;
    expect(events.find((e) => e.company_key === "genentech")?.tech).toBe(false);
    expect(airtable).toMatchObject({
      source: "ca_warn",
      company_raw: "Formagrid Inc. dba Airtable",
      company_key: "airtable",
      announced_on: "2026-11-20",
      effective_on: "2027-01-19",
      employees: 190,
      kind: "layoff",
      county: "San Francisco County",
      address: "799 Market Street  San Francisco CA 94103",
      bay_area: true,
      tech: true,
    });
    const mcd = events.find((e) => e.company_key === "mcdonalds")!;
    expect(mcd).toMatchObject({ kind: "closure", bay_area: false, tech: false });
    // A notice date typed a year off falls back to the processed date.
    expect(events.find((e) => e.company_key === "gopro")?.announced_on).toBe("2026-12-16");
    // Not a tech industry code: tech comes from the layoffs.fyi company list.
    expect(events.find((e) => e.company_key === "uber")).toMatchObject({ tech: false, bay_area: true });
  });

  it("keeps the same key for the same notice across reports", () => {
    expect(parseEddWarn(fixture).map((e) => e.source_key)).toEqual(parseEddWarn(fixture).map((e) => e.source_key));
  });

  it("marks WARN notices of companies layoffs.fyi tracks as tech, and dedupes", () => {
    const events = markTech(parseEddWarn(fixture), new Set(["uber"]));
    expect(events.find((e) => e.company_key === "uber")?.tech).toBe(true);
    expect(dedupe([...events, ...events])).toHaveLength(events.length);
  });
});

describe("layoffs.fyi", () => {
  const year = {
    layoffEvents: [
      { company: "Vanta", slug: "vanta", date: "2026-12-15", count: null, percent: 0.16, source: "https://www.vanta.com/changes-to-vantas-team" },
      { company: "PushPress", slug: "pushpress", date: "2026-12-12", count: 36, percent: 1, source: "LinkedIn" },
      { company: "", slug: "x", date: "2026-12-01" },
    ],
  };

  it("maps a year of events", () => {
    const events = mapFyiYear(year);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ source: "layoffs_fyi", source_key: "vanta|2026-12-15", company_key: "vanta", percent: 0.16, employees: null, tech: true, bay_area: null, source_url: "https://www.vanta.com/changes-to-vantas-team" });
    expect(events[1]).toMatchObject({ kind: "closure", employees: 36, source_url: null });
    expect(fyiSlug(events[0].source_key)).toBe("vanta");
  });

  it("enriches from the company page", () => {
    const [vanta] = mapFyiYear(year);
    const company = {
      events: [{ date: "2026-12-15", industry: "Security", country: "United States" }],
      wiki: { extract: "Vanta is a security and compliance automation platform based in the San Francisco Bay Area." },
    };
    expect(enrichFyiEvent(vanta, company)).toMatchObject({ industry: "Security", country: "United States", bay_area: true });
    expect(enrichFyiEvent(vanta, { events: [], wiki: { extract: "A company in Austin." } }).bay_area).toBeNull();
  });
});

describe("Layoffs page grouping", () => {
  const row = (o: Partial<LayoffRow>): LayoffRow => ({
    id: Math.random().toString(36),
    source: "ca_warn",
    company: "Qualcomm",
    company_key: "qualcomm",
    matched_company_id: null,
    announced_on: "2026-11-01",
    effective_on: null,
    employees: null,
    percent: null,
    kind: "layoff",
    county: "Santa Clara County",
    address: null,
    industry: null,
    bay_area: true,
    source_url: null,
    about: null,
    ...o,
  });

  it("sums WARN sites and joins layoffs.fyi for the same company", () => {
    const groups = groupLayoffs([
      row({ employees: 40, address: "3165 Kifer Road  Santa Clara CA 95051", effective_on: "2026-12-31" }),
      row({ employees: 60, address: "3000 Oakmead Village Court  Santa Clara CA 95051", matched_company_id: "jobo:1" }),
      row({ source: "layoffs_fyi", employees: 80, announced_on: "2026-11-03", source_url: "https://example.com/q", county: null }),
      row({ company: "Vanta", company_key: "vanta", source: "layoffs_fyi", percent: 0.16, announced_on: "2026-12-15", county: null }),
    ]);
    expect(groups.map((g) => g.company)).toEqual(["Vanta", "Qualcomm"]);
    expect(groups[1]).toMatchObject({ employees: 100, notices: 2, latest: "2026-11-03", effective: "2026-12-31", places: ["Santa Clara"], matchedCompanyIds: ["jobo:1"] });
    expect(groups[1].sources).toEqual([{ source: "ca_warn", url: null }, { source: "layoffs_fyi", url: "https://example.com/q" }]);
    expect(groups[0].percent).toBe(0.16);
  });
});

describe("layoff wakes", () => {
  const pos = (company: string): Position => ({ title: "Engineer", company, companyKey: null, start: "2023-01", end: null, current: true, location: null, description: null });
  const ev = (o: { company_key: string; announced_on: string }) => ({
    id: "e", source: "ca_warn" as const, source_key: "k", company: "Cisco", effective_on: null, employees: 182, percent: null, kind: "layoff", county: null, bay_area: true, source_url: null, ...o,
  });

  it("wakes on a layoff at their current employer announced after they started waiting", () => {
    const events = [ev({ company_key: "cisco", announced_on: "2026-12-01" }), ev({ company_key: "cisco", announced_on: "2026-10-01" }), ev({ company_key: "intel", announced_on: "2026-12-02" })];
    expect(layoffsFor(pos("Cisco"), "2026-11-15T10:00:00Z", events).map((e) => e.announced_on)).toEqual(["2026-12-01"]);
    expect(layoffsFor(pos("Stripe"), "2026-11-15T10:00:00Z", events)).toEqual([]);
    expect(layoffsFor(null, "2026-11-15T10:00:00Z", events)).toEqual([]);
  });
});
