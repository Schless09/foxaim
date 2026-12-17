import "server-only";
/**
 * MpcBrain intake. Every Fathom call with someone outside the team lands on the Interviews page
 * with one question: is this person MPC'able? Yes makes them a candidate and builds their
 * profile from the call; no is remembered so the call never asks again.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { FathomClient, FathomError, pickInterviewee, transcriptToText, type FathomMeeting } from "@/lib/fathom/client";
import { buildMpcCandidateProfile, MpcProfileError } from "@/lib/mpc/profile-build";
import { mergeBuiltMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { claimInboxResumeFor, syncSlackResumes } from "@/lib/mpc/resumes";
import { importAtlasForCandidate } from "@/lib/mpc/atlas-import";
import { atlasClientFor } from "@/lib/atlas/sync";
import { runDueSearches, syncCandidateSearches } from "@/lib/mpc/searches";
import { runDueJudging } from "@/lib/mpc/judge";
import { importRgtmHiringManagers, runDueHiringManagers } from "@/lib/mpc/hiringManagers";

/** First sync looks this far back. */
export const MPC_FATHOM_LOOKBACK_DAYS = 90;
const MAX_PAGES = 10;

type Admin = ReturnType<typeof createAdminClient>;

export function interviewRow(workspaceId: string, m: FathomMeeting) {
  const who = pickInterviewee(m);
  const start = m.recording_start_time ?? m.scheduled_start_time ?? m.created_at;
  const end = m.recording_end_time;
  const duration = end ? Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000)) : null;
  return {
    workspace_id: workspaceId,
    fathom_recording_id: m.recording_id,
    // Fathom's own title first: recruiters rename calls there ("Frank Lou (procense swe)").
    title: m.title?.trim() || m.meeting_title?.trim() || "",
    occurred_at: start,
    duration_seconds: Number.isFinite(duration) ? duration : null,
    recorded_by_email: m.recorded_by?.email?.toLowerCase() ?? null,
    recorded_by_name: m.recorded_by?.name ?? null,
    interviewee_name: who.name,
    interviewee_email: who.email,
    invitees: m.calendar_invitees.map((i) => ({ name: i.name, email: i.email, is_external: i.is_external })),
    share_url: m.share_url ?? null,
    fathom_url: m.url ?? null,
    summary_text: m.default_summary?.markdown_formatted ?? null,
    transcript_text: transcriptToText(m.transcript) || null,
  };
}

/** Pulls new Fathom calls into one workspace. Existing rows keep their decision. */
export async function syncFathomInterviews(
  workspaceId: string,
  opts: { client?: FathomClient | null; admin?: Admin; deadline?: number; now?: Date } = {},
): Promise<{ fetched: number; saved: number; error?: string }> {
  const client = opts.client === undefined ? FathomClient.fromEnv() : opts.client;
  if (!client) return { fetched: 0, saved: 0, error: "RECRUITCHA_FATHOM_API_KEY is not set" };
  const admin = opts.admin ?? createAdminClient();
  const now = opts.now ?? new Date();
  const { data: settings } = await admin.from("workspace_settings").select("mpc_fathom_synced_at").eq("workspace_id", workspaceId).single();
  const last = settings?.mpc_fathom_synced_at as string | null | undefined;
  // A day of overlap: Fathom can finish processing a call after the last sync ran.
  const since = last ? new Date(Date.parse(last) - 86_400_000) : new Date(now.getTime() - MPC_FATHOM_LOOKBACK_DAYS * 86_400_000);

  let cursor: string | null = null;
  let fetched = 0;
  let saved = 0;
  let complete = false;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      const res = await client.listExternalMeetings({ createdAfter: since.toISOString(), cursor });
      fetched += res.items.length;
      const rows = res.items.filter((m) => m.recording_id && (m.transcript?.length ?? 0) > 0).map((m) => interviewRow(workspaceId, m));
      if (rows.length) {
        const { error, count } = await admin.from("mpc_interviews").upsert(rows, { onConflict: "workspace_id,fathom_recording_id", count: "exact" });
        if (error) throw new Error(error.message);
        saved += count ?? rows.length;
      }
      cursor = res.nextCursor;
      if (!cursor) {
        complete = true;
        break;
      }
    }
  } catch (e) {
    const message = e instanceof FathomError || e instanceof Error ? e.message : String(e);
    logger.warn("mpc.fathom_sync_failed", { workspaceId, error: message });
    return { fetched, saved, error: message };
  }
  // Move the cursor only after reading everything, so a cut-short run picks up the rest next time.
  if (complete) await admin.from("workspace_settings").update({ mpc_fathom_synced_at: now.toISOString() }).eq("workspace_id", workspaceId);
  return { fetched, saved };
}

/** Hourly cron, every workspace with MPC on: new Fathom calls, then new Slack resumes (rebuilding the profiles they land on). */
export async function runMpcSync(opts: { deadline?: number } = {}) {
  const admin = createAdminClient();
  const { data } = await admin.from("workspace_settings").select("workspace_id").eq("mpc_enabled", true);
  const out: Record<string, unknown> = {};
  for (const w of data ?? []) {
    const ws = w.workspace_id as string;
    if (opts.deadline && Date.now() > opts.deadline) break;
    const interviews = await syncFathomInterviews(ws, { admin, deadline: opts.deadline });
    const resumes = await syncSlackResumes(ws, { admin, deadline: opts.deadline }).catch((e) => ({ error: (e as Error).message, candidates: [] as string[] }));
    for (const id of resumes.candidates) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      await rebuildCandidateProfile({ workspaceId: ws, candidateId: id, admin });
    }
    out[ws] = { interviews, resumes };
  }
  // Matching: each shared search reads Wilbur's job boards about once a day.
  const deadline = opts.deadline ?? Date.now() + 120_000;
  // One-time: copy the old RecruitchaGTM hiring-manager cache in, up to a minute a run.
  out.hmImport = await importRgtmHiringManagers({ deadline: Math.min(deadline, Date.now() + 60_000), admin }).catch((e) => ({ error: (e as Error).message }));
  out.searches = await runDueSearches({ deadline, admin }).catch((e) => ({ error: (e as Error).message }));
  // Then the AI judge reads each candidate's top jobs it hasn't read yet (daily spend cap).
  out.judge = await runDueJudging({ deadline, admin }).catch((e) => ({ error: (e as Error).message }));
  // Then who hires for each candidate's top matches (free caches first, paid searches capped daily).
  out.hiringManagers = await runDueHiringManagers({ deadline, admin }).catch((e) => ({ error: (e as Error).message }));
  return out;
}

function splitName(full: string | null): { first: string | null; last: string | null } {
  const parts = (full ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: null, last: null };
  return { first: parts[0], last: parts.length > 1 ? parts.slice(1).join(" ") : null };
}

/**
 * Yes, MPC'able: finds or makes the candidate (by email), files the call as context, links the
 * interview, then builds the profile. A failed build is saved on the candidate, not thrown.
 */
export async function makeCandidateFromInterview(args: { workspaceId: string; interviewId: string; userId: string; admin?: Admin }) {
  const admin = args.admin ?? createAdminClient();
  const { data: iv } = await admin.from("mpc_interviews").select("*").eq("workspace_id", args.workspaceId).eq("id", args.interviewId).single();
  if (!iv) throw new MpcProfileError("Interview not found.");

  let candidateId = iv.candidate_id as string | null;
  if (!candidateId && iv.interviewee_email) {
    const { data: existing } = await admin.from("mpc_candidates").select("id").eq("workspace_id", args.workspaceId).ilike("primary_email", iv.interviewee_email).maybeSingle();
    candidateId = (existing?.id as string | undefined) ?? null;
  }
  if (!candidateId) {
    const name = splitName(iv.interviewee_name);
    const { data: created, error } = await admin
      .from("mpc_candidates")
      .insert({
        workspace_id: args.workspaceId,
        recruiter_id: args.userId,
        source: "fathom",
        first_name: name.first,
        last_name: name.last,
        full_name: iv.interviewee_name || iv.interviewee_email || iv.title || "Unnamed candidate",
        primary_email: iv.interviewee_email,
        emails: iv.interviewee_email ? [iv.interviewee_email] : [],
        last_confirmed_at: iv.occurred_at,
      })
      .select("id")
      .single();
    if (error || !created) throw new Error(error?.message ?? "Could not create the candidate");
    candidateId = created.id as string;
  }

  if (iv.transcript_text) {
    await admin.from("mpc_context_items").upsert(
      {
        workspace_id: args.workspaceId,
        candidate_id: candidateId,
        kind: "transcript",
        source: "fathom",
        external_id: String(iv.fathom_recording_id),
        title: iv.title || "Fathom call",
        content_text: iv.transcript_text,
        occurred_at: iv.occurred_at,
      },
      { onConflict: "candidate_id,source,external_id" },
    );
  }
  await admin
    .from("mpc_interviews")
    .update({ decision: "mpc", decided_by: args.userId, decided_at: new Date().toISOString(), candidate_id: candidateId })
    .eq("id", args.interviewId);

  // A resume someone dropped in Slack before the call was marked MPC'able.
  await claimInboxResumeFor({ workspaceId: args.workspaceId, candidateId, admin }).catch((e) =>
    logger.warn("mpc.claim_resume_failed", { candidateId, error: (e as Error).message }),
  );
  // Their Atlas record (resume, other calls, notes), when the workspace has Atlas connected.
  let atlas: string | null = null;
  const conn = await atlasClientFor(args.workspaceId).catch(() => null);
  if (conn) {
    try {
      const r = await importAtlasForCandidate({ workspaceId: args.workspaceId, candidateId, admin, client: conn.client });
      atlas = atlasSummary(r);
    } catch (e) {
      atlas = `Atlas: ${(e as Error).message}`;
      logger.info("mpc.atlas_import_skipped", { candidateId, error: (e as Error).message });
    }
  }
  await rebuildCandidateProfile({ workspaceId: args.workspaceId, candidateId, admin });
  return { candidateId, atlas };
}

/** Rebuilds a candidate's profile from their resume and every transcript on file (newest first). */
export async function rebuildCandidateProfile(args: { workspaceId: string; candidateId: string; admin?: Admin }) {
  const admin = args.admin ?? createAdminClient();
  const { data: cand } = await admin.from("mpc_candidates").select("id, resume_text, profile").eq("workspace_id", args.workspaceId).eq("id", args.candidateId).single();
  if (!cand) throw new MpcProfileError("Candidate not found.");
  const { data: items } = await admin
    .from("mpc_context_items")
    .select("kind, title, content_text, occurred_at")
    .eq("candidate_id", args.candidateId)
    .in("kind", ["transcript", "call_note", "recruiter_note", "atlas_note", "resume"])
    .order("occurred_at", { ascending: false, nullsFirst: false });
  // Notes and summaries first, then transcripts newest first: the build reads the first 20,000
  // characters, and one long call shouldn't push everything else out.
  const calls = (items ?? [])
    .filter((i) => i.kind !== "resume")
    .sort((a, b) => Number(a.kind === "transcript") - Number(b.kind === "transcript") || String(b.occurred_at ?? "").localeCompare(String(a.occurred_at ?? "")));
  const transcriptText = calls.map((i) => `=== ${i.title || i.kind}${i.occurred_at ? ` (${String(i.occurred_at).slice(0, 10)})` : ""} ===\n${i.content_text}`).join("\n\n");
  const resumeText = (cand.resume_text as string | null) || (items ?? []).find((i) => i.kind === "resume")?.content_text || "";
  try {
    const built = await buildMpcCandidateProfile({ resumeText, transcriptText });
    // Keep what the recruiter confirmed by hand.
    const profile = mergeBuiltMpcCandidateProfile(cand.profile, built.profile);
    const patch: Record<string, unknown> = {
      profile,
      profile_flags: built.flags,
      profile_model: built.model,
      profile_error: null,
      profile_built_at: new Date().toISOString(),
    };
    if (profile.current_title) patch.title = profile.current_title;
    if (profile.current_company) patch.company_name = profile.current_company;
    if (profile.location.value) patch.location_text = profile.location.value;
    await admin.from("mpc_candidates").update(patch).eq("id", args.candidateId);
    // Point the candidate at the shared searches for their new profile; new ones run on the next sweep.
    await syncCandidateSearches({ workspaceId: args.workspaceId, candidateId: args.candidateId, admin, runNew: false });
    return { ok: true as const, flags: built.flags.length };
  } catch (e) {
    const message = (e as Error).message;
    logger.warn("mpc.profile_build_failed", { candidateId: args.candidateId, error: message });
    await admin.from("mpc_candidates").update({ profile_error: message.slice(0, 500) }).eq("id", args.candidateId);
    return { ok: false as const, error: message };
  }
}

/** One line for the recruiter on what came from Atlas. */
export function atlasSummary(r: { resume: string; calls: number; notes: number; failures: string[] }): string {
  const parts = [
    r.resume === "file" ? "resume" : r.resume === "atlas_profile" ? "work history (no resume file)" : null,
    r.calls ? `${r.calls} call${r.calls === 1 ? "" : "s"}` : null,
    r.notes ? `${r.notes} note${r.notes === 1 ? "" : "s"}` : null,
  ].filter(Boolean);
  const got = parts.length ? `Atlas: added ${parts.join(", ")}` : "Atlas: nothing new";
  return r.failures.length ? `${got}. Couldn't read: ${r.failures[0]}` : got;
}
