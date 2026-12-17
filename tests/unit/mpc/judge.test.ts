import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { WILBUR_SUPABASE_URL: "https://wilbur.test", WILBUR_SUPABASE_SECRET_KEY: "secret", GEMINI_API_KEY: "test" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

const { judgeCandidate, readJudgments } = await import("@/lib/mpc/judge");
const { candidateMatches, runSearch, syncCandidateSearches } = await import("@/lib/mpc/searches");
const { __setMpcGeminiClient } = await import("@/lib/mpc/profile-build");
const { normalizeMpcCandidateProfile } = await import("@/lib/mpc/candidateProfile");
const { mpcJudgeProfileHash } = await import("@/lib/mpc/matchJudge");

const WS = "11111111-1111-4111-8111-111111111111";
const CAND = "33333333-3333-4333-8333-333333333333";
const known = (value: unknown) => ({ value, state: "known" as const, evidence: "said so", source: "transcript" });
const profile = normalizeMpcCandidateProfile({
  current_title: "Senior Software Engineer",
  level: known("senior"),
  location: known("San Francisco, CA"),
  wants: { roles: known(["Backend Engineer"]), work_model: known(["hybrid"]), stages: known(["series_a"]) },
});
const TRANSCRIPT = "Jane Doe: I want to own the payments backend end to end at a small team.";
const DESCRIPTION = "Hybrid, 3 days in our SF office. You will own our payments backend in Go.";
// 30 days old: inside the 21 to 50 day target window.
const posted = new Date(Date.now() - 30 * 86_400_000).toISOString();

function stubWilbur() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = [];
      if (url.includes("/handy_jobs?select=id,description&")) body = [{ id: "1", description: DESCRIPTION }];
      else if (url.includes("/handy_jobs?select=id,salary_min")) body = [{ id: "1", salary_min: 180000, salary_max: 220000, salary_currency: "USD", description: DESCRIPTION }];
      else if (url.includes("/handy_jobs?")) body = [{ id: "1", title: "Senior Backend Engineer", company_name: "Acme", company_domain: "acme.com", location: "San Francisco, CA", listing_url: "https://jobs.acme.com/1", date_posted: posted, latitude: 37.78, longitude: -122.41 }];
      else if (url.includes("/jobo_companies?") && url.includes("company_size")) body = [{ id: "c1", name: "Acme", domain: "acme.com", company_size: "11-50", funding_stage_norm: "series_a" }];
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
}

function stubGemini(cost = { promptTokenCount: 10_000, candidatesTokenCount: 1_000 }) {
  const calls: string[] = [];
  const generateContent = vi.fn(async ({ contents }: { contents: string }) => {
    calls.push(contents);
    const factor = (note: string, evidence: string) => ({ rating: "strong", note, evidence });
    return {
      text: JSON.stringify({
        jobs: [
          {
            ref: "J1",
            specialism: factor("Backend payments work", "own our payments backend in Go"),
            skills: { rating: "unknown", note: "", evidence: "" },
            setting: { rating: "unknown", note: "", evidence: "" },
            motivation: factor("Wants payments ownership", "own the payments backend end to end"),
            red_flags: [],
            mismatch: null,
            summary: "Payments backend owner at a small team.",
          },
        ],
      }),
      modelVersion: "gemini-test",
      usageMetadata: cost,
    };
  });
  __setMpcGeminiClient({ models: { generateContent } } as never);
  return { calls, generateContent };
}

beforeEach(async () => {
  db = createFakeDb({
    mpc_candidates: [{ id: CAND, workspace_id: WS, full_name: "Jane Doe", status: "active", title: "Senior Software Engineer", profile, resume_text: "" }],
    mpc_context_items: [{ id: "i1", workspace_id: WS, candidate_id: CAND, kind: "transcript", title: "Call", content_text: TRANSCRIPT, occurred_at: posted }],
    workspace_settings: [{ workspace_id: WS, mpc_enabled: true }],
  });
  stubWilbur();
  const { searches } = await syncCandidateSearches({ workspaceId: WS, candidateId: CAND, runNew: false });
  for (const s of searches) await runSearch(db.client as never, s);
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setMpcGeminiClient(null);
});

describe("MpcBrain AI judge", () => {
  it("reads the shortlist once, saves verdicts with checked quotes, and lifts the match", async () => {
    const { calls } = stubGemini();
    const before = await candidateMatches({ workspaceId: WS, candidateId: CAND, profile });
    const r = await judgeCandidate({ workspaceId: WS, candidateId: CAND });
    expect(r).toMatchObject({ judged: 1, pending: 0, skipped: "" });
    expect(r.costUsd).toBeCloseTo(0.008, 5);
    // The candidate's name never reaches the model.
    expect(calls[0]).not.toContain("Jane");
    expect(calls[0]).toContain(DESCRIPTION);
    const saved = await readJudgments(db.client as never, CAND, mpcJudgeProfileHash(profile));
    expect(saved.get("handy:1")?.factors.specialism.rating).toBe("strong");
    const after = await candidateMatches({ workspaceId: WS, candidateId: CAND, profile, judgments: saved });
    expect(after.matches[0].judged).toBe(true);
    expect(after.matches[0].fit_score!).toBeGreaterThan(before.matches[0].fit_score!);
    expect(after.matches[0].why.lifts).toContain("Backend payments work");
    // Nothing new: no second call.
    expect(await judgeCandidate({ workspaceId: WS, candidateId: CAND })).toMatchObject({ judged: 0, skipped: "" });
    expect(calls).toHaveLength(1);
  });

  it("drops a rating whose quote isn't really in the text", async () => {
    const generateContent = vi.fn(async () => ({
      text: JSON.stringify({ jobs: [{ ref: "J1", specialism: { rating: "strong", note: "Made up", evidence: "led a team of forty engineers at google" }, red_flags: [], mismatch: null, summary: "" }] }),
      modelVersion: "gemini-test",
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
    }));
    __setMpcGeminiClient({ models: { generateContent } } as never);
    await judgeCandidate({ workspaceId: WS, candidateId: CAND });
    const saved = await readJudgments(db.client as never, CAND, mpcJudgeProfileHash(profile));
    expect(saved.get("handy:1")?.factors.specialism.rating).toBe("unknown");
  });

  it("stops at the daily spend cap", async () => {
    const { calls } = stubGemini();
    db.tables.mpc_match_judgments = [{ id: "old", workspace_id: WS, candidate_id: CAND, warehouse_job_id: "x", profile_hash: "old", cost_usd: 5, created_at: new Date().toISOString() }];
    const r = await judgeCandidate({ workspaceId: WS, candidateId: CAND });
    expect(r).toMatchObject({ judged: 0, pending: 1, skipped: "daily_cap" });
    expect(calls).toHaveLength(0);
  });

  it("a profile change means the job is read again", async () => {
    const { calls } = stubGemini();
    await judgeCandidate({ workspaceId: WS, candidateId: CAND });
    db.tables.mpc_candidates[0].profile = { ...profile, headline: "Changed after a second call" };
    await judgeCandidate({ workspaceId: WS, candidateId: CAND });
    expect(calls).toHaveLength(2);
  });
});
