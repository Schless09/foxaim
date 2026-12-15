"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { mpcEnabled } from "@/lib/mpc/gate";
import { makeCandidateFromInterview, rebuildCandidateProfile, syncFathomInterviews } from "@/lib/mpc/interviews";
import { MPC_CANDIDATE_STATUSES } from "@/lib/mpc/types";

async function mpcWorkspace() {
  const ctx = await requireWorkspace("member");
  if (!(await mpcEnabled(ctx.workspace.id))) throw new UserFacingError("MPC'able Candidates isn't switched on for this workspace");
  return ctx;
}

const refresh = (candidateId?: string) => {
  revalidatePath("/candidates");
  if (candidateId) revalidatePath(`/candidates/${candidateId}`);
};

/** Pulls new calls from Fathom now (the hourly cron does the same). */
export const syncMpcInterviews = action(z.object({}), async () => {
  const { workspace, user } = await mpcWorkspace();
  await enforceRateLimit(`mpc-sync:${user.id}`, 5, 60);
  const r = await syncFathomInterviews(workspace.id);
  if (r.error) throw new UserFacingError(`Fathom: ${r.error}`);
  refresh();
  return r;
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
      return { candidateId: r.candidateId };
    }
    // No, or undo a no. A yes isn't undone here: the candidate is archived from their page instead.
    if (iv.decision === "mpc") throw new UserFacingError("This person is already a candidate. Archive them from their page.");
    await admin
      .from("mpc_interviews")
      .update(decision === "pending" ? { decision, decided_by: null, decided_at: null } : { decision, decided_by: user.id, decided_at: new Date().toISOString() })
      .eq("id", id);
    refresh();
    return { candidateId: null };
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
    refresh(id);
    return { status };
  },
);
