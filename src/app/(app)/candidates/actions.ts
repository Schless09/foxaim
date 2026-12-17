"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { mpcEnabled } from "@/lib/mpc/gate";
import { atlasSummary, makeCandidateFromInterview, rebuildCandidateProfile, syncFathomInterviews } from "@/lib/mpc/interviews";
import { importAtlasForCandidate } from "@/lib/mpc/atlas-import";
import { MPC_CANDIDATE_STATUSES } from "@/lib/mpc/types";
import { runSearch, syncCandidateSearches } from "@/lib/mpc/searches";
import { judgeCandidate } from "@/lib/mpc/judge";
import { hiringManagersForCandidate } from "@/lib/mpc/hiringManagers";
import { logger } from "@/lib/logger";
import { attachInboxResume, resolveSlackChannels, syncSlackResumes } from "@/lib/mpc/resumes";

async function mpcWorkspace() {
  const ctx = await requireWorkspace("member");
  if (!(await mpcEnabled(ctx.workspace.id))) throw new UserFacingError("MPC'able Candidates isn't switched on for this workspace");
  return ctx;
}

const refresh = (candidateId?: string) => {
  revalidatePath("/candidates");
  if (candidateId) revalidatePath(`/candidates/${candidateId}`);
};

/** Pulls new calls from Fathom and new resumes from Slack now (the hourly cron does the same). */
export const syncMpcInterviews = action(z.object({}), async () => {
  const { workspace, user } = await mpcWorkspace();
  await enforceRateLimit(`mpc-sync:${user.id}`, 5, 60);
  const r = await syncFathomInterviews(workspace.id);
  const resumes = await syncSlackResumes(workspace.id).catch((e) => ({ files: 0, attached: 0, waiting: 0, candidates: [] as string[], error: (e as Error).message }));
  for (const id of resumes.candidates) await rebuildCandidateProfile({ workspaceId: workspace.id, candidateId: id });
  refresh();
  if (r.error) throw new UserFacingError(`Fathom: ${r.error}`);
  return { saved: r.saved, resumes: resumes.files, attached: resumes.attached, slackError: resumes.error ?? null };
});

/** Which Slack channels resumes are read from (names or IDs). */
export const setMpcResumeChannels = action(z.object({ channels: z.string().max(1000) }), async ({ channels }) => {
  const { workspace } = await mpcWorkspace();
  const names = channels.split(/[\s,]+/).filter(Boolean).slice(0, 20);
  const r = names.length ? await resolveSlackChannels(names) : { ids: [], missing: [] as string[] };
  if ("error" in r && r.error) throw new UserFacingError(`Slack: ${r.error}${r.error === "missing_scope" ? " (the Slack app needs channels:read and groups:read)" : ""}`);
  if (r.missing.length) throw new UserFacingError(`Couldn't find ${r.missing.map((m) => `#${m}`).join(", ")}. Invite the FoxAim app to private channels first.`);
  await createAdminClient().from("workspace_settings").update({ mpc_resume_channels: r.ids, mpc_slack_error: null }).eq("workspace_id", workspace.id);
  refresh();
  return { channels: r.ids.length };
});

/** Attaches a Slack resume from the inbox to a candidate and rebuilds their profile. */
export const attachMpcInboxResume = action(z.object({ inboxId: z.string().uuid(), candidateId: z.string().uuid() }), async ({ inboxId, candidateId: id }) => {
  const { workspace, user } = await mpcWorkspace();
  await enforceRateLimit(`mpc-build:${user.id}`, 20, 60);
  await loadCandidate(id, workspace.id);
  await attachInboxResume({ workspaceId: workspace.id, inboxId, candidateId: id });
  const built = await rebuildCandidateProfile({ workspaceId: workspace.id, candidateId: id });
  refresh(id);
  return { rebuilt: built.ok };
});

export const dismissMpcInboxResume = action(z.object({ inboxId: z.string().uuid() }), async ({ inboxId }) => {
  const { workspace } = await mpcWorkspace();
  await createAdminClient().from("mpc_resume_inbox").update({ status: "dismissed" }).eq("workspace_id", workspace.id).eq("id", inboxId).eq("status", "unmatched");
  refresh();
  return { dismissed: true };
});

/** The recruiter's answer to "Is this person MPC'able?". Yes builds the candidate and profile. */
export const decideMpcInterview = action(
  z.object({ id: z.string().uuid(), decision: z.enum(["mpc", "not_mpc", "pending"]) }),
  async ({ id, decision }) => {
    const { workspace, user } = await mpcWorkspace();
    const admin = createAdminClient();
    const { data: iv } = await admin.from("mpc_interviews").select("id, decision, candidate_id").eq("workspace_id", workspace.id).eq("id", id).single();
    if (!iv) throw new UserFacingError("Interview not found");
    if (decision === "mpc") {
      await enforceRateLimit(`mpc-build:${user.id}`, 20, 60);
      const r = await makeCandidateFromInterview({ workspaceId: workspace.id, interviewId: id, userId: user.id, admin });
      refresh(r.candidateId);
      return { candidateId: r.candidateId, atlas: r.atlas };
    }
    // No, or undo a no. A yes isn't undone here: the candidate is archived from their page instead.
    if (iv.decision === "mpc") throw new UserFacingError("This person is already a candidate. Archive them from their page.");
    await admin
      .from("mpc_interviews")
      .update(decision === "pending" ? { decision, decided_by: null, decided_at: null } : { decision, decided_by: user.id, decided_at: new Date().toISOString() })
      .eq("id", id);
    refresh();
    return { candidateId: null, atlas: null };
  },
);

const candidateId = z.object({ candidateId: z.string().uuid() });

async function loadCandidate(id: string, workspaceId: string) {
  const { data } = await createAdminClient().from("mpc_candidates").select("id").eq("workspace_id", workspaceId).eq("id", id).single();
  if (!data) throw new UserFacingError("Candidate not found");
}

export const rebuildMpcProfile = action(candidateId, async ({ candidateId: id }) => {
  const { workspace, user } = await mpcWorkspace();
  await enforceRateLimit(`mpc-build:${user.id}`, 20, 60);
  await loadCandidate(id, workspace.id);
  const r = await rebuildCandidateProfile({ workspaceId: workspace.id, candidateId: id });
  refresh(id);
  if (!r.ok) throw new UserFacingError(r.error);
  return r;
});

export const saveMpcResume = action(
  z.object({ candidateId: z.string().uuid(), text: z.string().max(60_000), filename: z.string().max(200).optional() }),
  async ({ candidateId: id, text, filename }) => {
    const { workspace } = await mpcWorkspace();
    await loadCandidate(id, workspace.id);
    await createAdminClient()
      .from("mpc_candidates")
      .update({ resume_text: text.trim() || null, resume_filename: filename ?? null })
      .eq("id", id);
    refresh(id);
    return { saved: true };
  },
);

export const setMpcCandidateStatus = action(
  z.object({ candidateId: z.string().uuid(), status: z.enum(MPC_CANDIDATE_STATUSES as unknown as [string, ...string[]]) }),
  async ({ candidateId: id, status }) => {
    const { workspace } = await mpcWorkspace();
    await loadCandidate(id, workspace.id);
    await createAdminClient().from("mpc_candidates").update({ status }).eq("id", id);
    // Placed or off market: their searches pause once no looking candidate needs them.
    await syncCandidateSearches({ workspaceId: workspace.id, candidateId: id, runNew: false });
    refresh(id);
    return { status };
  },
);

/** Pulls the candidate's Atlas record (resume, calls, notes) and rebuilds the profile. */
export const importMpcFromAtlas = action(
  z.object({ candidateId: z.string().uuid(), lookup: z.string().trim().max(300).optional() }),
  async ({ candidateId: id, lookup }) => {
    const { workspace, user } = await mpcWorkspace();
    await enforceRateLimit(`mpc-build:${user.id}`, 20, 60);
    await loadCandidate(id, workspace.id);
    let summary: string;
    try {
      summary = atlasSummary(await importAtlasForCandidate({ workspaceId: workspace.id, candidateId: id, lookup: lookup || null }));
    } catch (e) {
      throw new UserFacingError((e as Error).message);
    }
    const built = await rebuildCandidateProfile({ workspaceId: workspace.id, candidateId: id });
    refresh(id);
    return { summary, rebuilt: built.ok, error: built.ok ? null : built.error };
  },
);

/** Re-points the candidate at their shared searches and reads Wilbur's job boards for them now. */
export const runMpcMatching = action(z.object({ candidateId: z.string().uuid() }), async ({ candidateId: id }) => {
  const { workspace, user } = await mpcWorkspace();
  await enforceRateLimit(`mpc-match:${user.id}`, 6, 60);
  await loadCandidate(id, workspace.id);
  const admin = createAdminClient();
  const { searches, note } = await syncCandidateSearches({ workspaceId: workspace.id, candidateId: id, admin, runNew: false });
  if (!searches.length) throw new UserFacingError(note || "No searches for this candidate yet: confirm the roles and location they want.");
  const results = [];
  for (const search of searches) results.push(await runSearch(admin, search));
  const failed = results.filter((r) => !r.ok);
  if (failed.length === results.length) {
    refresh(id);
    throw new UserFacingError(`Couldn't read jobs: ${failed[0].error}`);
  }
  const judge = await judgeCandidate({ workspaceId: workspace.id, candidateId: id, admin }).catch((e) => ({ judged: 0, pending: 0, costUsd: 0, skipped: "" as const, error: (e as Error).message }));
  const hms = await hiringManagersForCandidate({ workspaceId: workspace.id, candidateId: id, admin }).catch((e) => {
    logger.warn("mpc.hm_candidate_failed", { error: (e as Error).message });
    return { companies: 0, found: 0, costUsd: 0, skipped: "" as const };
  });
  refresh(id);
  return { searches: results.length, jobs: results.reduce((n, r) => n + r.found, 0), failed: failed.length, judged: judge.judged, judgeSkipped: judge.skipped, hiringManagers: hms.found, hmSkipped: hms.skipped };
});
