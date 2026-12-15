import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@google/genai";

const envState: Record<string, string | undefined> = {};
vi.mock("@/lib/env", () => ({ env: () => envState }));

const { buildMpcCandidateProfile, buildMpcProfilePrompt, mergeMpcProfileParts, __setMpcGeminiClient, MPC_PROFILE_MODELS } = await import("@/lib/mpc/profile-build");
const { dealbreakerFlags } = await import("@/lib/mpc/dealbreakers");
const { normalizeMpcCandidateProfile } = await import("@/lib/mpc/candidateProfile");

const known = (value: unknown, evidence = "quote") => ({ value, state: "known", evidence, source: "transcript" });

const BACKGROUND = { headline: "Backend engineer", current_title: "Senior Engineer", current_company: "Acme", level: known("senior"), experience: [], skills: [] };
const WANTS = {
  wants: { roles: known(["Backend engineer"]), work_model: known(["remote"]) },
  logistics: { salary_floor: known({ amount: 180000, currency: "USD", period: "year" }) },
  no_gos: [{ text: "No crypto", evidence: "I won't work in crypto again", source: "transcript" }],
};

function fakeGemini(answer: (prompt: string, model: string) => unknown) {
  const calls: Array<{ model: string; prompt: string }> = [];
  const generateContent = vi.fn(async ({ model, contents }: { model: string; contents: string }) => {
    calls.push({ model, prompt: contents });
    const a = answer(contents, model);
    if (a instanceof Error) throw a;
    return a as object;
  });
  __setMpcGeminiClient({ models: { generateContent } } as never);
  return calls;
}

describe("MpcBrain profile build", () => {
  beforeEach(() => {
    for (const k of Object.keys(envState)) delete envState[k];
    envState.GEMINI_API_KEY = "test";
  });

  it("asks for each part with the right section and the clipped inputs", () => {
    const bg = buildMpcProfilePrompt("background", { resumeText: "RESUME TEXT", transcriptText: "CALL" });
    const wants = buildMpcProfilePrompt("wants", { resumeText: "", transcriptText: "x".repeat(25000) });
    expect(bg).toContain("WHAT THEY HAVE DONE");
    expect(bg).toContain("RESUME TEXT");
    expect(wants).toContain("WHAT THEY WANT NEXT");
    expect(wants).toContain("RESUME:\n(none)");
    expect(wants).not.toContain("x".repeat(20001));
  });

  it("merges the two parts and normalizes", async () => {
    const calls = fakeGemini((prompt) => ({
      text: JSON.stringify(prompt.includes("WHAT THEY WANT NEXT") ? WANTS : BACKGROUND),
      candidates: [{ finishReason: "STOP" }],
    }));
    const r = await buildMpcCandidateProfile({ resumeText: "resume", transcriptText: "I won't work in crypto again. Base is 180k minimum." });
    expect(calls).toHaveLength(2);
    expect(calls[0].model).toBe(MPC_PROFILE_MODELS[0]);
    expect(r.profile.current_company).toBe("Acme");
    expect(r.profile.logistics.salary_floor.value?.amount).toBe(180000);
    expect(r.profile.no_gos).toHaveLength(1);
    expect(r.flags).toEqual([]);
  });

  it("retries a cut-off answer, then moves to the next model when one isn't available", async () => {
    let n = 0;
    const calls = fakeGemini((prompt, model) => {
      if (!prompt.includes("WHAT THEY WANT NEXT")) return { text: JSON.stringify(BACKGROUND), candidates: [{ finishReason: "STOP" }] };
      n++;
      if (model === MPC_PROFILE_MODELS[0]) return new ApiError({ message: "not found", status: 404 });
      if (n === 2) return { text: '{"wants":', candidates: [{ finishReason: "MAX_TOKENS" }] };
      return { text: JSON.stringify(WANTS), candidates: [{ finishReason: "STOP" }] };
    });
    const r = await buildMpcCandidateProfile({ resumeText: "resume", transcriptText: "" });
    expect(r.profile.wants.work_model.value).toEqual(["remote"]);
    expect(calls.filter((c) => c.prompt.includes("WHAT THEY WANT NEXT")).map((c) => c.model)).toEqual([MPC_PROFILE_MODELS[0], MPC_PROFILE_MODELS[1], MPC_PROFILE_MODELS[1]]);
  });

  it("uses the env model override", async () => {
    envState.FOXAIM_MPC_PROFILE_MODEL = "gemini-x, gemini-y";
    const calls = fakeGemini((prompt) => ({ text: JSON.stringify(prompt.includes("WANT NEXT") ? WANTS : BACKGROUND) }));
    await buildMpcCandidateProfile({ resumeText: "resume", transcriptText: "" });
    expect(new Set(calls.map((c) => c.model))).toEqual(new Set(["gemini-x"]));
  });

  it("fails clearly with no inputs or no key", async () => {
    await expect(buildMpcCandidateProfile({ resumeText: " ", transcriptText: "" })).rejects.toThrow(/resume or a call transcript/);
    delete envState.GEMINI_API_KEY;
    await expect(buildMpcCandidateProfile({ resumeText: "r", transcriptText: "" })).rejects.toThrow(/GEMINI_API_KEY/);
  });

  it("merges parts without letting background keys leak into wants", () => {
    const merged = mergeMpcProfileParts({ headline: "h", wants: "bad" }, WANTS);
    expect(merged.headline).toBe("h");
    expect(merged.wants).toBe(WANTS.wants);
  });
});

describe("dealbreaker guard", () => {
  const empty = normalizeMpcCandidateProfile({});
  const call = [
    "Recruiter: What are you looking for comp wise?",
    "Candidate: I'd need at least $175k base to move.",
    "Candidate: I really want to stay fully remote, I moved to Tahoe.",
    "Candidate: I'm on an H-1B so I'd need a transfer.",
    "Candidate: I won't do adtech again, that was miserable.",
  ].join("\n");

  it("flags each dealbreaker the profile left out, with the line that triggered it", () => {
    const flags = dealbreakerFlags(empty, call);
    expect(flags.map((f) => f.field)).toEqual(["salary_floor", "work_model", "needs_sponsorship", "no_gos"]);
    expect(flags[0].quote).toContain("$175k");
    expect(flags[3].quote).toContain("adtech");
  });

  it("stays quiet when the profile already has them", () => {
    const full = normalizeMpcCandidateProfile({
      wants: { work_model: known(["remote"]) },
      logistics: { salary_floor: known({ amount: 175000, currency: "USD", period: "year" }), needs_sponsorship: known(true) },
      no_gos: [{ text: "No adtech", evidence: "I won't do adtech again", source: "transcript" }],
    });
    expect(dealbreakerFlags(full, call)).toEqual([]);
  });

  it("does nothing without a transcript and ignores numbers that aren't pay", () => {
    expect(dealbreakerFlags(empty, "")).toEqual([]);
    expect(dealbreakerFlags(empty, "We grew the team from 12 to 200 people over three years.")).toEqual([]);
  });
});
