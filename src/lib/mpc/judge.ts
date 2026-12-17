import "server-only";
import { ApiError as GeminiApiError } from "@google/genai";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { mpcCandidateIsLooking } from "@/lib/mpc/freshness";
import {
  buildMpcJudgePrompt,
  MPC_JUDGE_BATCH,
  mpcJudgeCandidateBrief,
  mpcJudgeDocument,
  mpcJudgeProfileHash,
  mpcPlainJobDescription,
  parseMpcJudgeResponse,
  type MpcJudgeJob,
  type MpcMatchJudgment,
} from "@/lib/mpc/matchJudge";
import { mpcGeminiClient } from "@/lib/mpc/profile-build";
import { loadCandidateJobs } from "@/lib/mpc/searches";
import { mpcJudgeShortlist, type MpcRankableSearchJob } from "@/lib/mpc/sharedSearchMatches";
import { MPC_HANDY_ID_PREFIX } from "@/lib/mpc/sharedSearchPlan";

/**
 * MpcBrain step 3: Gemini reads the top of each candidate's rule ranking (30 jobs) against their
 * resume and calls, and rates specialism, skills, setting and motivation, each with a quote that
 * code checks is really in the text. Verdicts are saved per profile version, so a job is read
 * once until the profile changes. Spend is capped per workspace per UTC day.
 * Ported from RecruitchaGTMSaaS matchJudgeServer.ts, on Gemini, without live job-board reads.
 */

type Admin = ReturnType<typeof createAdminClient>;

export const MPC_JUDGE_MODELS = ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-2.5-flash"];
/** USD per million tokens, a little above Flash list prices so the cap errs on the safe side. */
const PRICE_IN = 0.5;
const PRICE_OUT = 3;
const DEFAULT_DAILY_USD = 2;
const CALL_CONCURRENCY = 2;
const DESCRIPTION_BATCH = 20;

function judgeModels(): string[] {
  return env().FOXAIM_MPC_JUDGE_MODEL?.split(",").map((m) => m.trim()).filter(Boolean) ?? MPC_JUDGE_MODELS;
}

export function mpcJudgeDailyCapUsd(): number {
  const cap = env().FOXAIM_MPC_JUDGE_DAILY_USD;
  return typeof cap === "number" && Number.isFinite(cap) ? cap : DEFAULT_DAILY_USD;
}

/** Saved verdicts for this profile version, by warehouse job id. */
export async function readJudgments(admin: Admin, candidateId: string, profileHash: string): Promise<Map<string, MpcMatchJudgment>> {
  const out = new Map<string, MpcMatchJudgment>();
  const { data, error } = await admin.from("mpc_match_judgments").select("warehouse_job_id,judgment").eq("candidate_id", candidateId).eq("profile_hash", profileHash).limit(1000);
  if (error) {
    logger.warn("mpc.judge_read_failed", { error: error.message });
    return out;
  }
  for (const row of data ?? []) {
    const judgment = row.judgment as MpcMatchJudgment | null;
    if (judgment && typeof judgment === "object" && judgment.factors) out.set(String(row.warehouse_job_id), judgment);
  }
  return out;
}

export async function judgeSpentTodayUsd(admin: Admin, workspaceId: string, now: Date = new Date()): Promise<number> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const { data, error } = await admin.from("mpc_match_judgments").select("cost_usd").eq("workspace_id", workspaceId).gte("created_at", dayStart.toISOString()).limit(20000);
  if (error) throw new Error(error.message);
  return (data ?? []).reduce((sum, row) => sum + (Number(row.cost_usd) || 0), 0);
}

/** Job text from Wilbur, by warehouse job id. Postings with no saved text are judged without one. */
async function fetchDescriptions(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const e = env();
  const board = ids.filter((id) => id.startsWith(MPC_HANDY_ID_PREFIX)).map((id) => id.slice(MPC_HANDY_ID_PREFIX.length));
  if (!board.length || !e.WILBUR_SUPABASE_URL || !e.WILBUR_SUPABASE_SECRET_KEY) return out;
  const url = e.WILBUR_SUPABASE_URL.replace(/\/$/, "");
  for (let i = 0; i < board.length; i += DESCRIPTION_BATCH) {
    const inList = encodeURIComponent(`(${board.slice(i, i + DESCRIPTION_BATCH).map((v) => `"${v.replace(/"/g, '\\"')}"`).join(",")})`);
    try {
      const res = await fetch(`${url}/rest/v1/handy_jobs?select=id,description&id=in.${inList}`, {
        headers: { apikey: e.WILBUR_SUPABASE_SECRET_KEY, Authorization: `Bearer ${e.WILBUR_SUPABASE_SECRET_KEY}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Wilbur ${res.status}`);
      for (const row of (await res.json()) as Array<{ id: string; description: string | null }>) {
        const plain = mpcPlainJobDescription(String(row.description || ""));
        if (plain) out.set(`${MPC_HANDY_ID_PREFIX}${row.id}`, plain);
      }
    } catch (error) {
      logger.warn("mpc.judge_description_failed", { error: (error as Error).message });
    }
  }
  return out;
}

/** The candidate's resume and calls, as the profile build reads them. */
async function candidateDocuments(admin: Admin, candidateId: string, resumeText: string | null) {
  const { data: items } = await admin
    .from("mpc_context_items")
    .select("kind, title, content_text, occurred_at")
    .eq("candidate_id", candidateId)
    .in("kind", ["transcript", "call_note", "recruiter_note", "atlas_note", "resume"])
    .order("occurred_at", { ascending: false, nullsFirst: false });
  const calls = (items ?? [])
    .filter((i) => i.kind !== "resume")
    .sort((a, b) => Number(a.kind === "transcript") - Number(b.kind === "transcript") || String(b.occurred_at ?? "").localeCompare(String(a.occurred_at ?? "")));
  return {
    resume: resumeText || (items ?? []).find((i) => i.kind === "resume")?.content_text || "",
    transcript: calls.map((i) => `=== ${i.title || i.kind} ===\n${i.content_text}`).join("\n\n"),
  };
}

type Call = { text: string; model: string; costUsd: number };

async function callJudge(prompt: string): Promise<Call> {
  let lastError = "no model answered";
  for (const model of judgeModels()) {
    try {
      const res = await mpcGeminiClient().models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 12_000 },
      });
      const usage = res.usageMetadata;
      const out = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
      const costUsd = ((usage?.promptTokenCount ?? 0) * PRICE_IN + out * PRICE_OUT) / 1_000_000;
      return { text: res.text ?? "", model: res.modelVersion ?? model, costUsd };
    } catch (e) {
      const status = e instanceof GeminiApiError ? e.status : 0;
      lastError = (e as Error).message.slice(0, 300);
      if (![400, 403, 404].includes(status)) break; // only an unavailable model moves on to the next
    }
  }
  throw new Error(lastError);
}

async function inBatches<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

export type MpcJudgeRunResult = { judged: number; pending: number; costUsd: number; skipped: "" | "not_configured" | "daily_cap" | "no_profile" };

/** Judges the candidate's shortlisted jobs that have no verdict for the current profile. Spends Gemini money, never credits. */
export async function judgeCandidate(args: { workspaceId: string; candidateId: string; admin?: Admin; now?: Date }): Promise<MpcJudgeRunResult> {
  const admin = args.admin ?? createAdminClient();
  const none = (skipped: MpcJudgeRunResult["skipped"], pending = 0): MpcJudgeRunResult => ({ judged: 0, pending, costUsd: 0, skipped });
  const { data: cand } = await admin.from("mpc_candidates").select("id,full_name,status,profile,resume_text").eq("workspace_id", args.workspaceId).eq("id", args.candidateId).maybeSingle();
  if (!cand?.profile || !mpcCandidateIsLooking(String(cand.status))) return none("no_profile");
  const profile = normalizeMpcCandidateProfile(cand.profile);
  const hash = mpcJudgeProfileHash(profile);
  const [{ jobs, stages }, existing] = await Promise.all([loadCandidateJobs(admin, args.workspaceId, args.candidateId), readJudgments(admin, args.candidateId, hash)]);
  const pending = mpcJudgeShortlist({ profile, jobs, stages }).filter((item) => !existing.has(item.job.warehouse_job_id));
  if (!pending.length) return none("");
  if (!env().GEMINI_API_KEY) return none("not_configured", pending.length);
  const cap = mpcJudgeDailyCapUsd();
  let spent = await judgeSpentTodayUsd(admin, args.workspaceId, args.now);
  if (spent >= cap) return none("daily_cap", pending.length);

  const [docs, descriptions] = await Promise.all([
    candidateDocuments(admin, args.candidateId, cand.resume_text as string | null),
    fetchDescriptions(pending.map((item) => item.job.warehouse_job_id)),
  ]);
  const name = String(cand.full_name || "");
  const brief = mpcJudgeCandidateBrief(profile);
  const resumeText = mpcJudgeDocument(docs.resume, name);
  const transcriptText = mpcJudgeDocument(docs.transcript, name);
  const candidateSource = [brief, resumeText, transcriptText].join("\n");

  const batches: Array<Array<{ job: MpcRankableSearchJob; stage: string }>> = [];
  for (let i = 0; i < pending.length; i += MPC_JUDGE_BATCH) batches.push(pending.slice(i, i + MPC_JUDGE_BATCH));
  let judged = 0;
  let cost = 0;
  await inBatches(batches, CALL_CONCURRENCY, async (batch) => {
    if (spent >= cap) return;
    const jobs: MpcJudgeJob[] = batch.map((item, index) => ({
      ref: `J${index + 1}`,
      title: item.job.title,
      company_name: item.job.company_name,
      location: item.job.location_label,
      stage: item.stage,
      company_size: item.job.company_size,
      industries: item.job.industries || [],
      description: descriptions.get(item.job.warehouse_job_id) || "",
    }));
    const sources = new Map(jobs.map((job) => [job.ref, [candidateSource, job.title, job.company_name, job.location, job.description].join("\n")]));
    try {
      const call = await callJudge(buildMpcJudgePrompt({ brief, resumeText, transcriptText, jobs }));
      cost += call.costUsd;
      spent += call.costUsd;
      const verdicts = parseMpcJudgeResponse(call.text, sources);
      const rows = jobs.flatMap((job, index) => {
        const judgment = verdicts.get(job.ref);
        if (!judgment) return [];
        return [
          {
            workspace_id: args.workspaceId,
            candidate_id: args.candidateId,
            warehouse_job_id: batch[index].job.warehouse_job_id,
            profile_hash: hash,
            model: call.model,
            judgment,
            cost_usd: call.costUsd / verdicts.size,
          },
        ];
      });
      if (!rows.length) {
        logger.warn("mpc.judge_unreadable", { candidateId: args.candidateId, model: call.model });
        return;
      }
      const { error } = await admin.from("mpc_match_judgments").upsert(rows, { onConflict: "candidate_id,warehouse_job_id,profile_hash", ignoreDuplicates: true });
      if (error) throw new Error(error.message);
      judged += rows.length;
    } catch (error) {
      logger.warn("mpc.judge_batch_failed", { candidateId: args.candidateId, error: (error as Error).message });
    }
  });
  return { judged, pending: Math.max(0, pending.length - judged), costUsd: cost, skipped: spent >= cap && judged < pending.length ? "daily_cap" : "" };
}

/** Hourly: judge looking candidates in MPC workspaces, newest profiles first, until the deadline. */
export async function runDueJudging(opts: { deadline: number; admin?: Admin }): Promise<Record<string, MpcJudgeRunResult>> {
  const admin = opts.admin ?? createAdminClient();
  const { data: enabled } = await admin.from("workspace_settings").select("workspace_id").eq("mpc_enabled", true);
  const out: Record<string, MpcJudgeRunResult> = {};
  for (const w of enabled ?? []) {
    const { data: cands } = await admin
      .from("mpc_candidates")
      .select("id")
      .eq("workspace_id", w.workspace_id)
      .eq("status", "active")
      .not("profile", "is", null)
      .order("profile_built_at", { ascending: false, nullsFirst: false })
      .limit(100);
    for (const c of cands ?? []) {
      if (Date.now() > opts.deadline) return out;
      const r = await judgeCandidate({ workspaceId: String(w.workspace_id), candidateId: String(c.id), admin });
      if (r.judged || r.skipped) out[String(c.id)] = r;
      if (r.skipped === "daily_cap" || r.skipped === "not_configured") break;
    }
  }
  return out;
}
