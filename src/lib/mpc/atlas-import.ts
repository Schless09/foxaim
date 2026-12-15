import "server-only";
/**
 * Atlas → MpcBrain: for one candidate, find their Atlas person (saved id, else their email or
 * LinkedIn), then file their resume, calls (transcript, AI summary, manual note) and Atlas
 * notes as context items. Runs on "Yes, MPC'able" and from the candidate page. The caller
 * rebuilds the profile. Ported from RecruitchaGTMSaaS (lib/mpc/atlasCandidateImport.ts).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { AtlasError, type AtlasClient } from "@/lib/atlas/client";
import { atlasClientFor } from "@/lib/atlas/sync";
import { extractResumeText, isResumeFile } from "@/lib/mpc/resume-text";
import { attachResume } from "@/lib/mpc/resumes";
import {
  atlasLookupQuery,
  atlasMeetingAt,
  atlasPersonEmail,
  atlasPersonLinkedin,
  atlasPersonLocation,
  atlasPersonName,
  atlasProfileResumeText,
  buildAtlasCallsText,
  formatAtlasAiNote,
  formatAtlasTranscript,
  isAtlasCandidateCall,
  pickAtlasResumeFile,
  sortAtlasMeetings,
  type AtlasAiNoteSection,
  type AtlasCallContent,
  type AtlasFile,
  type AtlasMeeting,
  type AtlasNote,
  type AtlasPerson,
  type AtlasPersonSummary,
  type AtlasTranscriptSegment,
} from "@/lib/mpc/atlas-text";

type Admin = ReturnType<typeof createAdminClient>;
const MAX_CALLS = 10;
const MAX_NOTES = 50;
/** An Atlas call this close to a Fathom call is the same call: Fathom's transcript is kept. */
const SAME_CALL_MS = 20 * 60_000;

export class MpcAtlasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MpcAtlasError";
  }
}

/** Plain-language Atlas errors; a permission miss means the key can't read that resource. */
export function explainAtlasError(e: unknown, what: string): MpcAtlasError {
  if (e instanceof AtlasError) {
    if (e.status === 401 && !/permission/i.test(e.message)) return new MpcAtlasError(`Atlas rejected the saved API key reading ${what}. Reconnect Atlas in Settings.`);
    if (e.status === 401 || e.status === 403)
      return new MpcAtlasError(`The Atlas API key can't read ${what}. It needs access to People, Files and Meetings: make a key with those and reconnect Atlas in Settings.`);
    if (e.status === 404) return new MpcAtlasError(`Atlas couldn't find ${what}.`);
    if (e.status === 429) return new MpcAtlasError("Atlas is rate limiting us. Try again in a minute.");
    if (e.status && e.status >= 500) return new MpcAtlasError(`Atlas had a problem sending ${what} (${e.status}). Try again in a minute.`);
  }
  return new MpcAtlasError(e instanceof Error ? e.message : String(e));
}

async function read<T>(client: AtlasClient, path: string, what: string, query?: Record<string, string | number>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.get<T>(path, query);
    } catch (e) {
      const retry = e instanceof AtlasError && e.retryable && attempt < 2;
      if (!retry) throw explainAtlasError(e, what);
      await new Promise((r) => setTimeout(r, attempt ? 2000 : 800));
    }
  }
}

/** Optional reads (one call's transcript, notes) record a failure instead of sinking the import. */
async function readOptional<T>(client: AtlasClient, path: string, what: string, failures: string[], query?: Record<string, string | number>): Promise<T | null> {
  try {
    return await read<T>(client, path, what, query);
  } catch (e) {
    failures.push((e as Error).message);
    return null;
  }
}

/** Exact Atlas lookup by email or LinkedIn URL (Atlas has no name search). */
export async function findAtlasPersonId(client: AtlasClient, inputs: Array<string | null | undefined>): Promise<string | null> {
  for (const input of inputs) {
    const query = input ? atlasLookupQuery(input) : null;
    if (!query) continue;
    const rows = await read<AtlasPersonSummary[]>(client, "/people/search", "people", query);
    const ids = [...new Set((rows ?? []).map((r) => r?.id).filter(Boolean))];
    if (ids.length === 1) return ids[0];
    if (ids.length > 1) throw new MpcAtlasError(`More than one Atlas person matches ${input}. Use their LinkedIn URL instead.`);
  }
  return null;
}

async function readCall(client: AtlasClient, call: AtlasMeeting, person: AtlasPerson, failures: string[]): Promise<AtlasCallContent> {
  const base = `/meetings/${encodeURIComponent(call.id)}`;
  const [transcript, aiNote, manualNote] = await Promise.all([
    call.hasTranscript ? readOptional<{ segments?: AtlasTranscriptSegment[] }>(client, `${base}/transcript`, "the call transcript", failures) : null,
    call.hasAiNotes ? readOptional<{ sections?: AtlasAiNoteSection[] }>(client, `${base}/note/ai`, "the call summary", failures) : null,
    call.hasManualNote ? readOptional<{ body?: string }>(client, `${base}/note/manual`, "the call notes", failures) : null,
  ]);
  return {
    id: call.id,
    title: String(call.name || ""),
    at: atlasMeetingAt(call),
    method: String(call.method || ""),
    transcript: formatAtlasTranscript({ segments: transcript?.segments ?? [], personId: person.id, candidateName: atlasPersonName(person) }),
    aiNote: formatAtlasAiNote(aiNote?.sections ?? []),
    manualNote: String(manualNote?.body ?? "").trim(),
  };
}

export type AtlasImportResult = {
  atlasPersonId: string;
  name: string;
  resume: "file" | "atlas_profile" | "kept" | "none";
  calls: number;
  skippedFathomDuplicates: number;
  notes: number;
  failures: string[];
};

/**
 * Imports one candidate's Atlas record. `lookup` (an email or LinkedIn URL) is used when the
 * candidate isn't linked yet and their own email doesn't find them.
 */
export async function importAtlasForCandidate(args: { workspaceId: string; candidateId: string; lookup?: string | null; admin?: Admin; client?: AtlasClient }): Promise<AtlasImportResult> {
  const admin = args.admin ?? createAdminClient();
  const client = args.client ?? (await atlasClientFor(args.workspaceId))?.client;
  if (!client) throw new MpcAtlasError("Connect Atlas in Settings first.");
  const { data: cand } = await admin
    .from("mpc_candidates")
    .select("id, full_name, atlas_person_id, primary_email, emails, linkedin_url, location_text, resume_text, resume_filename")
    .eq("workspace_id", args.workspaceId)
    .eq("id", args.candidateId)
    .single();
  if (!cand) throw new MpcAtlasError("Candidate not found.");

  const personId =
    (cand.atlas_person_id as string | null) ||
    (await findAtlasPersonId(client, [args.lookup, cand.primary_email as string | null, ...((cand.emails as string[] | null) ?? []), cand.linkedin_url as string | null]));
  if (!personId) throw new MpcAtlasError(`No Atlas person found for ${cand.full_name}. Enter their email or LinkedIn URL as it is in Atlas.`);
  const { data: other } = await admin.from("mpc_candidates").select("id, full_name").eq("workspace_id", args.workspaceId).eq("atlas_person_id", personId).neq("id", args.candidateId).maybeSingle();
  if (other) throw new MpcAtlasError(`That Atlas person is already linked to ${other.full_name}.`);

  const failures: string[] = [];
  const [person, files, meetings, notes] = await Promise.all([
    read<AtlasPerson>(client, `/people/${encodeURIComponent(personId)}`, "this person"),
    readOptional<AtlasFile[]>(client, "/files", "files", failures, { personId, pageSize: 50 }),
    read<AtlasMeeting[]>(client, "/meetings", "calls (Meetings)", { personId, pageSize: 50 }),
    readOptional<AtlasNote[]>(client, "/people/notes", "notes", failures, { personId, pageSize: MAX_NOTES }),
  ]);

  // Fathom already gave us these calls; don't feed the same conversation in twice.
  const { data: fathomItems } = await admin.from("mpc_context_items").select("occurred_at").eq("candidate_id", args.candidateId).eq("source", "fathom");
  const fathomTimes = (fathomItems ?? []).map((i) => Date.parse(i.occurred_at as string)).filter(Number.isFinite);
  const candidates = sortAtlasMeetings((meetings ?? []).filter(isAtlasCandidateCall)).slice(0, MAX_CALLS);
  const fresh = candidates.filter((m) => !fathomTimes.some((t) => Math.abs(t - Date.parse(atlasMeetingAt(m))) < SAME_CALL_MS));
  const calls = await Promise.all(fresh.map((m) => readCall(client, m, person, failures)));
  const now = new Date().toISOString();

  const items = calls
    .map((c) => ({ c, text: buildAtlasCallsText({ calls: [c], notes: [] }) }))
    .filter(({ text }) => text.trim())
    .map(({ c, text }) => ({
      workspace_id: args.workspaceId,
      candidate_id: args.candidateId,
      kind: "transcript",
      source: "atlas",
      external_id: c.id,
      title: c.title.trim() && !/^untitled/i.test(c.title) ? `Atlas: ${c.title.trim()}` : "Atlas call",
      content_text: text,
      occurred_at: c.at || now,
    }));
  const liveNotes = (notes ?? []).filter((n) => !n.deletedAt && String(n.text ?? "").trim());
  if (liveNotes.length) {
    const newest = liveNotes.map((n) => String(n.createdAt ?? "")).sort().pop() || now;
    items.push({
      workspace_id: args.workspaceId,
      candidate_id: args.candidateId,
      kind: "atlas_note",
      source: "atlas",
      external_id: "notes",
      title: "Notes in Atlas",
      content_text: buildAtlasCallsText({ calls: [], notes: liveNotes }),
      occurred_at: newest,
    });
  }
  if (items.length) {
    const { error } = await admin.from("mpc_context_items").upsert(items, { onConflict: "candidate_id,source,external_id" });
    if (error) throw new MpcAtlasError(error.message);
  }

  // Resume: the Atlas file, else their Atlas work history. A resume already on file stays.
  let resume: AtlasImportResult["resume"] = cand.resume_text ? "kept" : "none";
  const file = pickAtlasResumeFile(files ?? []);
  if (file && isResumeFile(String(file.filename || ""))) {
    try {
      const link = await read<{ url?: string }>(client, `/files/${encodeURIComponent(file.id)}/download`, "the resume");
      if (link?.url) {
        const text = await extractResumeText(await client.download(link.url), String(file.filename));
        // Keep a recruiter's upload; replace an older Atlas or Slack resume.
        const ownUpload = (await admin.from("mpc_context_items").select("id").eq("candidate_id", args.candidateId).eq("kind", "resume").eq("source", "manual").limit(1)).data?.length;
        if (!ownUpload) {
          await attachResume({ workspaceId: args.workspaceId, candidateId: args.candidateId, text, filename: String(file.filename), source: "atlas", externalId: file.id, occurredAt: file.created_at ?? now, admin });
          resume = "file";
        }
      }
    } catch (e) {
      failures.push(`Resume: ${(e as Error).message}`);
    }
  }
  const patch: Record<string, unknown> = { atlas_person_id: personId };
  if (resume === "none") {
    const fromProfile = atlasProfileResumeText(person);
    if (fromProfile) {
      patch.resume_text = fromProfile;
      patch.resume_filename = "Atlas profile";
      resume = "atlas_profile";
    }
  }
  const linkedin = atlasPersonLinkedin(person.identities);
  if (linkedin && !cand.linkedin_url) patch.linkedin_url = linkedin.startsWith("http") ? linkedin : `https://www.${linkedin}`;
  const email = atlasPersonEmail(person.identities);
  if (email) {
    const emails = new Set(((cand.emails as string[] | null) ?? []).map((e) => e.toLowerCase()));
    if (!emails.has(email.toLowerCase())) patch.emails = [...emails, email.toLowerCase()];
    if (!cand.primary_email) patch.primary_email = email.toLowerCase();
  }
  const location = atlasPersonLocation(person);
  if (location && !cand.location_text) patch.location_text = location;
  const { error } = await admin.from("mpc_candidates").update(patch).eq("id", args.candidateId);
  if (error) throw new MpcAtlasError(error.message);

  if (failures.length) logger.warn("mpc.atlas_import_partial", { candidateId: args.candidateId, failures });
  return {
    atlasPersonId: personId,
    name: atlasPersonName(person),
    resume,
    calls: items.filter((i) => i.kind === "transcript").length,
    skippedFathomDuplicates: candidates.length - fresh.length,
    notes: liveNotes.length,
    failures,
  };
}
