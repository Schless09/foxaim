import { describe, expect, it, vi } from "vitest";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { renderOpenRoles, summarizeRoles } from "@/lib/intel/open-roles-summary";

const envState: Record<string, unknown> = {};
vi.mock("@/lib/env", () => ({ env: () => envState }));
const { jobBoardUrl } = await import("@/lib/intel/company");
const { boardLead, citeUrl, EVIDENCE_SOURCE, joboPatch, recentRoundEvent, shareWithWilbur, stageNorm, usdLabel } = await import("@/lib/companies/wilbur-share");

const NOW = new Date("2026-12-09T12:00:00Z");
const brief = (over: Partial<CompanyBrief> = {}): CompanyBrief => ({
  name: "Checksum",
  summary: "AI test automation.",
  isPublic: false,
  acquiredBy: null,
  fundingStage: "seed",
  totalFundingUsd: 2_000_000,
  lastRound: { type: "Seed", amountUsd: 2_000_000, date: "2022-09-19" },
  employeeCount: 19,
  headcountTrend: null,
  news: [],
  sources: ["https://example.com/checksum-seed"],
  domain: "checksum.ai",
  via: "web",
  researchedAt: NOW.toISOString(),
  ...over,
});

describe("sharing research with Wilbur", () => {
  it("normalizes round names and amounts like Wilbur", () => {
    expect(stageNorm("Series E")).toBe("series_e");
    expect(stageNorm("Pre-seed")).toBe("pre_seed");
    expect(stageNorm("seed")).toBe("seed");
    expect(stageNorm("Series J")).toBe("series_h_plus");
    expect(stageNorm("Venture round")).toBeNull();
    expect(usdLabel(2_000_000)).toBe("$2M");
    expect(usdLabel(334_000_000)).toBe("$334M");
    expect(usdLabel(1_500_000_000)).toBe("$1.5B");
  });

  it("upgrades an earlier stage and fills the last round, tagged so Jobo won't clobber it", () => {
    // Wilbur had Checksum as pre-seed with no total or round.
    const p = joboPatch(brief(), { id: "j1", funding_stage_norm: "pre_seed", total_funding_usd: null, last_funding_round_date: null }, NOW)!;
    expect(p).toMatchObject({
      funding_stage_norm: "seed",
      funding_stage: "Seed",
      total_funding_usd: 2_000_000,
      total_funding: "$2M",
      last_funding_round_type: "Seed",
      last_funding_round_type_norm: "seed",
      last_funding_round_amount_usd: 2_000_000,
      last_funding_round_date: "2022-09-19",
      funding_evidence_source: EVIDENCE_SOURCE,
    });
    expect(EVIDENCE_SOURCE.startsWith("funding_event")).toBe(true); // Wilbur's isFundingEventEvidenceSource
    expect(p.funding_evidence_snippet).toContain("https://example.com/checksum-seed");
  });

  it("never downgrades a later stage, a larger total or a newer round", () => {
    const row = { id: "j1", funding_stage_norm: "series_a", total_funding_usd: 10_000_000, last_funding_round_date: "2024-01-01" };
    expect(joboPatch(brief(), row, NOW)).toBeNull();
    // Same stage, a clearly larger total (Banyan: $42M against a stale $33.2M): the total moves, an older round doesn't.
    const p = joboPatch(brief({ fundingStage: "series_a", totalFundingUsd: 30_000_000, lastRound: { type: "Series A", amountUsd: 20_000_000, date: "2022-03-30" } }), row, NOW)!;
    expect(p).toMatchObject({ total_funding_usd: 30_000_000 });
    expect(p.last_funding_round_date).toBeUndefined();
    // Within 5%: noise, no change.
    expect(joboPatch(brief({ fundingStage: "series_a", totalFundingUsd: 10_400_000, lastRound: null }), row, NOW)).toBeNull();
    // A later stage brings its total along.
    expect(joboPatch(brief({ totalFundingUsd: 60_000_000, lastRound: { type: "Series B", amountUsd: 40_000_000, date: "2026-05-01" } }), row, NOW)).toMatchObject({ funding_stage_norm: "series_b", total_funding_usd: 60_000_000, last_funding_round_date: "2026-05-01" });
    // An empty total is filled at the same stage.
    expect(joboPatch(brief({ fundingStage: "series_a", totalFundingUsd: 30_000_000, lastRound: null }), { ...row, total_funding_usd: null }, NOW)).toMatchObject({ total_funding_usd: 30_000_000 });
  });

  it("marks public and acquired companies", () => {
    expect(joboPatch(brief({ isPublic: true, lastRound: null, totalFundingUsd: null }), { id: "j", funding_stage_norm: "series_d", total_funding_usd: null, last_funding_round_date: null }, NOW)).toMatchObject({ funding_stage_norm: "public" });
    expect(joboPatch(brief({ acquiredBy: "Big Co", lastRound: null, totalFundingUsd: null }), { id: "j", funding_stage_norm: "public", total_funding_usd: null, last_funding_round_date: null }, NOW)).toMatchObject({ funding_stage_norm: "acquired" });
  });

  it("only a round from the last 60 days goes into the recent-raise feed", () => {
    expect(recentRoundEvent(brief(), null, NOW)).toBeNull(); // 2022
    const e = recentRoundEvent(brief({ name: "Uptool", domain: "uptool.com", lastRound: { type: "Series A", amountUsd: 15_000_000, date: "2026-11-20" } }), "https://www.linkedin.com/company/102046749/", NOW)!;
    expect(e).toMatchObject({ source: "foxaim_research", round_type: "series_a", amount_usd: 15_000_000, amount_raw: "$15M", announced_at: "2026-11-20", company_domain: "uptool.com", source_url: "https://example.com/checksum-seed", title: "Uptool raises Series A ($15M)" });
    expect(String(e.id)).toMatch(/^foxaim_research_[0-9a-f]{24}$/);
    expect(e).not.toHaveProperty("company_id"); // Wilbur's resolver links it
    // Same round researched again: same id, so it updates instead of duplicating.
    expect(recentRoundEvent(brief({ name: "Uptool", domain: "uptool.com", lastRound: { type: "Series A", amountUsd: 15_000_000, date: "2026-11-21" } }), null, NOW)!.id).toBe(e.id);
    // Month-only dates count from the 1st; unknown round types are skipped.
    expect(recentRoundEvent(brief({ lastRound: { type: "Series B", amountUsd: null, date: "2026-11" } }), null, NOW)).toMatchObject({ announced_at: "2026-11-01", amount_raw: "undisclosed" });
    expect(recentRoundEvent(brief({ lastRound: { type: "Venture", amountUsd: null, date: "2026-11-20" } }), null, NOW)).toBeNull();
  });

  it("does nothing without Wilbur configured or when turned off", async () => {
    expect(await shareWithWilbur(brief(), { linkedinUrl: null, now: NOW })).toEqual({ companies: 0, event: false, boardLead: false });
    envState.WILBUR_SUPABASE_URL = "https://wilbur.example.com";
    envState.WILBUR_SUPABASE_SECRET_KEY = "secret-key-123";
    envState.FOXAIM_WILBUR_SHARE = "off";
    expect(await shareWithWilbur(brief(), { linkedinUrl: null, now: NOW })).toEqual({ companies: 0, event: false, boardLead: false });
  });

  it("cites a lasting URL, not a Google grounding redirect", () => {
    const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
    expect(citeUrl({ sources: [redirect], news: [{ date: null, kind: "launch", headline: "x", url: "https://dagger.io/blog/1-0" }] })).toBe("https://dagger.io/blog/1-0");
    expect(citeUrl({ sources: [redirect], news: [] })).toBeNull();
    expect(citeUrl({ sources: ["https://techcrunch.com/x"], news: [] })).toBe("https://techcrunch.com/x");
  });

  it("hands Wilbur a job board lead to resolve, skipping aggregators", () => {
    expect(jobBoardUrl("https://jobs.ashbyhq.com/dagger")).toBe("https://jobs.ashbyhq.com/dagger");
    expect(jobBoardUrl("https://dagger.io/careers")).toBe("https://dagger.io/careers");
    expect(jobBoardUrl("https://www.linkedin.com/company/dagger-io/jobs")).toBeNull();
    expect(jobBoardUrl("https://wellfound.com/company/dagger/jobs")).toBeNull();
    expect(jobBoardUrl("dagger.io/careers")).toBeNull();
    expect(boardLead(brief({ name: "Dagger", domain: "dagger.io", jobBoardUrl: "https://jobs.ashbyhq.com/dagger" }), NOW)).toMatchObject({
      company_domain: "dagger.io", company_name: "Dagger", board_url: "https://jobs.ashbyhq.com/dagger", source: "foxaim_research", attempts: 0, resolved_at: null,
    });
    // Nothing found: Wilbur starts from the careers page.
    expect(boardLead(brief({ name: "Uptool", domain: "uptool.com", jobBoardUrl: null }), NOW).board_url).toBe("https://uptool.com/careers");
  });
});

describe("open roles", () => {
  const job = (title: string, family: string | null, date: string, extra: Partial<Parameters<typeof summarizeRoles>[1][number]> = {}) => ({
    title, location: "San Francisco, CA", is_remote: false, role_family: family, department: null, date_posted: date, first_seen_at: null, ...extra,
  });

  it("summarizes postings by area and recency, ignoring staffing agencies", () => {
    const r = summarizeRoles("ironcladapp.com", [
      job("Senior Software Engineer", "software_general", "2026-12-01"),
      job("Account Executive", "sales_ae", "2026-11-25", { is_remote: true }),
      job("Software Engineer, AI", "software_general", "2026-10-01"),
      job("Contract Engineer", "software_general", "2026-12-02", { is_staffing: true }),
      job("Office Manager", "unknown", "2026-06-01"),
    ], NOW, 300);
    expect(r).toMatchObject({ total: 4, recent30: 2, capped: false, byFamily: [{ family: "software_general", count: 2 }, { family: "sales_ae", count: 1 }] });
    const text = renderOpenRoles("Ironclad", r)!;
    expect(text).toContain("Open roles at Ironclad (our job feed, ironcladapp.com): 4 active, 2 posted in the last 30 days.");
    expect(text).toContain("By area: software general 2, sales ae 1.");
    expect(text).toContain("Account Executive (Remote) 2026-11-25");
  });

  it("no postings on record reads as unknown, and no lookup renders nothing", () => {
    expect(renderOpenRoles("Dagger", summarizeRoles("dagger.io", [], NOW, 300))).toMatch(/none on record.*doesn't mean they aren't hiring/);
    expect(renderOpenRoles("Dagger", null)).toBeNull();
  });
});
