import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import {
  applyMpcJudgment,
  buildMpcJudgePrompt,
  mpcJudgeCandidateBrief,
  mpcJudgeDocument,
  mpcJudgeProfileHash,
  mpcPlainJobDescription,
  mpcQuoteFound,
  parseMpcJudgeResponse,
  readMpcJudgment,
} from "@/lib/mpc/matchJudge";
import { finalizeMpcFit, type MpcMatchScore } from "@/lib/mpc/matchScore";
import { rankMpcSearchJobs, mpcJudgeShortlist, type MpcRankableSearchJob } from "@/lib/mpc/sharedSearchMatches";

const RESUME = "Senior Software Engineer at Dandy. Built the payments ledger in Go and Postgres, led a team of 4.";
const JD = "We need a backend engineer with production Go experience to own our billing platform. No agencies please.";
const SOURCE = `${RESUME}\n${JD}`;

const base: MpcMatchScore = { fit: 60, label: "Possible match", why: { lifts: ["Title matches a role they want"], risks: [], open: [] } };

function verdict(overrides: Record<string, unknown> = {}) {
  return {
    ref: "J1",
    specialism: { rating: "strong", note: "Backend payments work", evidence: "Built the payments ledger in Go and Postgres" },
    skills: { rating: "strong", note: "Production Go", evidence: "production Go experience to own our billing platform" },
    setting: { rating: "unknown", note: "", evidence: "" },
    motivation: { rating: "partial", note: "Owns a platform", evidence: "own our billing platform" },
    red_flags: [],
    mismatch: null,
    summary: "Strong backend fit for billing.",
    ...overrides,
  };
}

describe("mpcQuoteFound", () => {
  it("accepts exact quotes and six-word runs, ignoring case and punctuation", () => {
    assert.equal(mpcQuoteFound("built the payments ledger in Go", SOURCE), true);
    assert.equal(mpcQuoteFound("Built the payments ledger in Go and Postgres, then scaled it to 10 regions", SOURCE), true);
    assert.equal(mpcQuoteFound("Led the payments team at Stripe", SOURCE), false);
    assert.equal(mpcQuoteFound("Go", SOURCE), false);
  });
});

describe("readMpcJudgment", () => {
  it("keeps ratings backed by a real quote and turns the rest into unknown", () => {
    const judgment = readMpcJudgment(
      verdict({ setting: { rating: "weak", note: "Never at a startup", evidence: "worked only at Google for ten years" } }),
      SOURCE
    );
    assert.equal(judgment.factors.specialism.rating, "strong");
    assert.equal(judgment.factors.setting.rating, "unknown");
    assert.equal(judgment.factors.motivation.rating, "partial");
  });

  it("drops red flags and mismatches without a quote from the sources", () => {
    const judgment = readMpcJudgment(
      verdict({
        red_flags: [
          { note: "No agencies", evidence: "No agencies please" },
          { note: "Needs a licence", evidence: "must hold a Series 7 licence" },
        ],
        mismatch: { note: "Agency role", evidence: "this is an agency account role" },
      }),
      SOURCE
    );
    assert.deepEqual(judgment.red_flags.map((flag) => flag.note), ["No agencies"]);
    assert.equal(judgment.mismatch, null);
  });

  it("shortens a long note on a whole word", () => {
    const long =
      "Mid-market focus, NYC hybrid, established playbook, larger company leadership alignment and a clear path to running a team";
    const judgment = readMpcJudgment(
      verdict({ specialism: { rating: "strong", note: long, evidence: "Built the payments ledger in Go and Postgres" } }),
      SOURCE
    );
    const note = judgment.factors.specialism.note;
    assert.ok(note.length <= 101, note);
    assert.ok(note.endsWith("…"));
    assert.ok(long.startsWith(note.slice(0, -1)), "ends on a whole word");
    assert.ok(/[a-z]…$/.test(note) && long.includes(`${note.slice(0, -1)} `), "doesn't cut mid-word");
  });
});

describe("parseMpcJudgeResponse", () => {
  it("maps verdicts to known refs only, once each", () => {
    const text = JSON.stringify({ jobs: [verdict(), verdict({ ref: "J9" }), verdict({ summary: "duplicate" })] });
    const out = parseMpcJudgeResponse(`Here you go:\n${text}`, new Map([["J1", SOURCE]]));
    assert.deepEqual([...out.keys()], ["J1"]);
    assert.equal(out.get("J1")?.summary, "Strong backend fit for billing.");
    assert.equal(parseMpcJudgeResponse("not json", new Map([["J1", SOURCE]])).size, 0);
  });
});

describe("applyMpcJudgment", () => {
  it("adds points from the ratings and leads the Why with the judge's notes", () => {
    const judged = applyMpcJudgment(base, readMpcJudgment(verdict(), SOURCE));
    // specialism strong +14, skills strong +12, motivation partial 0; past 80 the ceiling bends.
    assert.equal(judged.fit, finalizeMpcFit(60 + 14 + 12 + 0, 0));
    assert.ok(judged.fit > 80 && judged.fit < 86, `fit ${judged.fit}`);
    assert.equal(judged.judged, true);
    assert.deepEqual(judged.why.lifts, ["Backend payments work", "Production Go", "Title matches a role they want"]);
    assert.equal(judged.why.evidence?.["Backend payments work"], "Built the payments ledger in Go and Postgres");
  });

  it("unknown ratings never move the score", () => {
    const unknown = readMpcJudgment({ ref: "J1" }, SOURCE);
    assert.equal(applyMpcJudgment(base, unknown).fit, 60);
  });

  it("a red flag subtracts and a mismatch caps the job at a long shot", () => {
    const flagged = readMpcJudgment(verdict({ red_flags: [{ note: "No agencies", evidence: "No agencies please" }] }), SOURCE);
    assert.equal(applyMpcJudgment(base, flagged).fit, 60 + 26 - 8);
    assert.equal(applyMpcJudgment(base, flagged).why.risks[0], "No agencies");
    const mismatch = readMpcJudgment(verdict({ mismatch: { note: "Billing ops, not engineering", evidence: "own our billing platform" } }), SOURCE);
    const capped = applyMpcJudgment(base, mismatch);
    assert.ok(capped.fit <= 35 && capped.fit > 20, `fit ${capped.fit}`);
    assert.equal(capped.label, "Long shot");
    assert.equal(capped.why.risks[0], "Billing ops, not engineering");
  });

  it("cannot boost a preference-miss score back to 100", () => {
    const scored: MpcMatchScore = {
      fit: 74,
      label: "Possible match",
      why: { lifts: ["Title matches a role they want"], risks: ["Outside the industries they want", "Not the company size they want"], open: [] },
      plus: 120,
      minus: 13,
      cap: 74,
    };
    const judged = applyMpcJudgment(scored, readMpcJudgment(verdict(), SOURCE));
    assert.ok(judged.fit <= 74, `fit ${judged.fit}`);
    assert.notEqual(judged.label, "Strong match");
    assert.ok(judged.why.risks.includes("Outside the industries they want"));
  });
});

describe("judge inputs", () => {
  it("removes the candidate's name and keeps salary, notice and visa out of the brief", () => {
    assert.equal(mpcJudgeDocument("Peter Smith — Senior Engineer. Peter led payments.", "Peter Smith"), "The candidate — Senior Engineer. The candidate led payments.");
    const profile = normalizeMpcCandidateProfile({
      headline: "Backend engineer",
      logistics: { salary_floor: { value: { amount: 250000, currency: "USD", period: "year" }, state: "known", evidence: "250k", source: "transcript" } },
    });
    const brief = mpcJudgeCandidateBrief(profile);
    assert.match(brief, /Backend engineer/);
    assert.doesNotMatch(brief, /250/);
    const prompt = buildMpcJudgePrompt({ brief, resumeText: "", transcriptText: "", jobs: [] });
    assert.match(prompt, /Never consider age/);
  });

  it("turns board HTML into plain text", () => {
    assert.equal(mpcPlainJobDescription("<p>Own billing&nbsp;&amp; payments</p><ul><li>Go</li></ul>"), "Own billing & payments\n Go");
  });

  it("hashes the profile ignoring build time", () => {
    const a = normalizeMpcCandidateProfile({ headline: "Backend engineer", built_at: "2026-11-01T00:00:00Z" });
    const b = normalizeMpcCandidateProfile({ headline: "Backend engineer", built_at: "2026-11-05T00:00:00Z" });
    const c = normalizeMpcCandidateProfile({ headline: "Frontend engineer" });
    assert.equal(mpcJudgeProfileHash(a), mpcJudgeProfileHash(b));
    assert.notEqual(mpcJudgeProfileHash(a), mpcJudgeProfileHash(c));
  });

  it("ignores the recruiter's match priority, so reordering keeps every verdict", () => {
    const a = normalizeMpcCandidateProfile({ headline: "Backend engineer" });
    const reordered = { ...a, match_priority: ["stage", "industry", "role"] };
    assert.equal(mpcJudgeProfileHash(a), mpcJudgeProfileHash(reordered));
  });
});

describe("ranking with verdicts", () => {
  const job = (id: string, title: string): MpcRankableSearchJob => ({
    warehouse_job_id: id,
    title,
    company_name: `Co ${id}`,
    company_domain: `${id}.com`,
    company_linkedin_url: "",
    company_logo_url: "",
    warehouse_company_id: "",
    listing_url: `https://${id}.com/job`,
    location_label: "Chicago, IL",
    work_model: "",
    experience_level: "",
    industries: ["Software"],
    company_size: "",
    date_posted: "2026-11-01",
    first_seen_at: "2026-11-01",
  });
  const profile = normalizeMpcCandidateProfile({
    wants: { roles: { value: ["Backend Engineer"], state: "known", evidence: "q", source: "transcript" } },
  });
  const jobs = [job("a", "Backend Engineer"), job("b", "Backend Engineer II")];

  it("a verdict re-orders matches, while the shortlist stays on rule score", () => {
    const mismatch = readMpcJudgment(verdict({ mismatch: { note: "Billing ops", evidence: "own our billing platform" } }), SOURCE);
    const ranked = rankMpcSearchJobs({ profile, jobs, stages: new Map(), judgments: new Map([["a", mismatch]]) });
    assert.equal(ranked[0].company_name, "Co b");
    assert.equal(ranked[1].judged, true);
    assert.equal(ranked[0].judged, false);
    const shortlist = mpcJudgeShortlist({ profile, jobs, stages: new Map(), limit: 1 });
    assert.equal(shortlist.length, 1);
    assert.equal(mpcJudgeShortlist({ profile: null, jobs, stages: new Map() }).length, 0);
  });
});
