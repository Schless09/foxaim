import { NextResponse } from "next/server";
import { AuthError, ForbiddenError, requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { UserFacingError } from "@/lib/actions";
import { mpcEnabled } from "@/lib/mpc/gate";
import { extractResumeText, ResumeFileError, RESUME_MAX_BYTES } from "@/lib/mpc/resume-text";
import { attachResume } from "@/lib/mpc/resumes";
import { rebuildCandidateProfile } from "@/lib/mpc/interviews";

// Reading the file, then rebuilding the profile (two Gemini calls).
export const maxDuration = 120;

/** Uploads a resume file (PDF, .docx, .txt) for an MPC'able candidate, then rebuilds their profile. */
export async function POST(request: Request) {
  try {
    const { workspace, user } = await requireWorkspace("member");
    if (!(await mpcEnabled(workspace.id))) return NextResponse.json({ error: "MPC'able Candidates isn't on for this workspace" }, { status: 403 });
    await enforceRateLimit(`mpc-build:${user.id}`, 20, 60);
    const form = await request.formData();
    const candidateId = String(form.get("candidateId") ?? "");
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "Choose a file" }, { status: 400 });
    if (file.size > RESUME_MAX_BYTES) return NextResponse.json({ error: "That file is over 10 MB." }, { status: 400 });
    const admin = createAdminClient();
    const { data: cand } = await admin.from("mpc_candidates").select("id").eq("workspace_id", workspace.id).eq("id", candidateId).maybeSingle();
    if (!cand) return NextResponse.json({ error: "Candidate not found" }, { status: 404 });

    const text = await extractResumeText(new Uint8Array(await file.arrayBuffer()), file.name);
    await attachResume({ workspaceId: workspace.id, candidateId, text, filename: file.name, source: "manual", externalId: `upload:${Date.now()}`, admin });
    const built = await rebuildCandidateProfile({ workspaceId: workspace.id, candidateId, admin });
    return NextResponse.json({ ok: true, characters: text.length, profile: built });
  } catch (e) {
    if (e instanceof ResumeFileError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: 401 });
    if (e instanceof ForbiddenError) return NextResponse.json({ error: e.message }, { status: 403 });
    if (e instanceof UserFacingError) return NextResponse.json({ error: e.message }, { status: 429 });
    return NextResponse.json({ error: "Could not read that resume" }, { status: 500 });
  }
}
