import "server-only";
/**
 * Finding a candidate in a client's ATS and saving the write-up there. Ashby and Atlas get a note. Dover
 * gets the recruiter's own scorecard for the recruiter screen, always as a draft: submitting it
 * notifies the hiring team and can move the candidate on, so that stays with the recruiter.
 * None of them ever creates a candidate.
 */
import { addNoteToCandidateId, lookupCandidate } from "@/lib/ashby/client";
import type { AtlasClient } from "@/lib/atlas/client";
import { atlasClientFor } from "@/lib/atlas/sync";
import { withDover, type DoverCall } from "@/lib/dover/mcp";
import type { DoverCandidateRow } from "@/lib/dover/match";
import { explainAtlasError, findAtlasPersonId } from "@/lib/mpc/atlas-import";
import { atlasPersonLinkedin, type AtlasPerson } from "@/lib/mpc/atlas-text";
import type { ScorecardClient, ScorecardRole } from "./clients";
import { normalizeLinkedInInput, renderHtml, renderPlain, scorecardAnswers, type WriteUp } from "./format";

export type AtsWho = { name: string; email: string | null; linkedInUrl: string | null };
export type AtsHit = { id: string; url: string | null; linkedInUrl: string | null; source: string | null; matchedBy: string };
export type AtsSaved = { ok: true; id: string; url: string | null } | { ok: false; reason: string };

export async function findInAts(client: ScorecardClient, role: ScorecardRole, who: AtsWho): Promise<AtsHit | null> {
  const { ats } = client;
  if (ats.kind === "ashby") return lookupCandidate(ats.keyEnv, who);
  if (ats.kind === "atlas") return findInAtlas(await atlas(ats.workspaceId), who);
  return withDover(ats.workspaceId, (call) => findInDover(call, role, who));
}

async function atlas(workspaceId: string) {
  const conn = await atlasClientFor(workspaceId);
  if (!conn) throw new Error("Atlas isn't connected. Connect it in the workspace's Settings, then retry.");
  return conn.client;
}

/** By email or LinkedIn only: Atlas can't search by name. */
async function findInAtlas(client: AtlasClient, who: AtsWho): Promise<AtsHit | null> {
  for (const [matchedBy, value] of [["email", who.email], ["linkedin", who.linkedInUrl]] as const) {
    const id = await findAtlasPersonId(client, [value]);
    if (!id) continue;
    const person = await client.get<AtlasPerson>(`/people/${encodeURIComponent(id)}`).catch((e) => {
      throw explainAtlasError(e, "this person");
    });
    const linkedIn = normalizeLinkedInInput(atlasPersonLinkedin(person.identities));
    return { id, url: null, linkedInUrl: linkedIn.ok ? linkedIn.url : null, source: null, matchedBy };
  }
  return null;
}

async function saveAtlasNote(client: AtlasClient, personId: string, w: WriteUp): Promise<AtsSaved> {
  try {
    // Already saved by a try whose answer got lost.
    const saved = (await client.notesFor(personId)).find((n) => n.text.includes(w.shareUrl));
    return { ok: true, id: saved?.id ?? (await client.addNote(personId, renderPlain(w))), url: null };
  } catch (e) {
    return { ok: false, reason: explainAtlasError(e, "notes").message };
  }
}

/** By email, else the only one with exactly that name; always on this role's job, since a scorecard belongs to one job. */
async function findInDover(call: DoverCall, role: ScorecardRole, who: AtsWho): Promise<AtsHit | null> {
  const search = async (args: Record<string, unknown>) => (await call<{ candidates?: DoverCandidateRow[] }>("find_candidate", { ...args, job_id: role.doverJobId, limit: 25 })).candidates ?? [];
  const sameName = (r: DoverCandidateRow) => (r.name ?? "").trim().toLowerCase() === who.name.trim().toLowerCase();
  let matchedBy = "email";
  let found = who.email ? await search({ email: who.email }) : [];
  if (found.length !== 1 && who.name.trim()) {
    matchedBy = "name";
    found = (await search({ query: who.name.trim() })).filter(sameName);
  }
  if (found.length !== 1) return null;
  const { candidate } = await call<{ candidate?: { linkedin_data?: { url?: string | null } | null } }>("get_candidate", { candidate_id: found[0].id });
  const url = found[0].url;
  const linkedIn = candidate?.linkedin_data?.url;
  return { id: found[0].id, url: url?.startsWith("https://") ? url : null, linkedInUrl: linkedIn?.startsWith("https://") ? linkedIn : null, source: null, matchedBy };
}

export async function saveToAts(client: ScorecardClient, candidateId: string, w: WriteUp, input: { rating: number | null; thoughts: string | null }): Promise<AtsSaved> {
  const { ats } = client;
  if (ats.kind === "ashby") {
    const note = await addNoteToCandidateId(ats.keyEnv, candidateId, renderHtml(w));
    return note.ok ? { ok: true, id: note.noteId, url: null } : { ok: false, reason: note.reason };
  }
  if (ats.kind === "atlas") return saveAtlasNote(await atlas(ats.workspaceId), candidateId, w);
  return withDover(ats.workspaceId, (call) => saveDoverScorecard(call, candidateId, w, input));
}

type DoverInterviews = { interviews?: { id: string; name: string }[] };
type DoverForm = { feedback_form?: { id: string; state?: string; url?: string; questions?: { id: string; label: string; type: string; answer?: { text?: string | null } | null }[] } };

async function saveDoverScorecard(call: DoverCall, candidateId: string, w: WriteUp, input: { rating: number | null; thoughts: string | null }): Promise<AtsSaved> {
  const { interviews } = await call<DoverInterviews>("list_candidate_interviews", { candidate_id: candidateId });
  const screen = interviews?.find((i) => /recruiter screen/i.test(i.name));
  if (!screen) return { ok: false, reason: "they have no recruiter screen in Dover yet. Move them to that stage, then retry." };

  const target = { candidate_id: candidateId, interview_id: screen.id };
  const { feedback_form: form } = await call<DoverForm>("get_feedback_form", target);
  if (!form) return { ok: false, reason: "Dover has no scorecard for the recruiter screen." };
  const done = (f: { id: string; url?: string }): AtsSaved => ({ ok: true, id: f.id, url: f.url?.startsWith("https://") ? f.url : null });
  const written = (form.questions ?? []).map((q) => q.answer?.text?.trim()).filter(Boolean);
  // Already saved by a try whose answer got lost.
  if (written.some((t) => t!.includes(w.shareUrl))) return done(form);
  if (written.length || form.state === "submitted") return { ok: false, reason: "the scorecard in Dover already has notes in it, so it was left alone." };

  const text = scorecardAnswers(w);
  const boxes = (form.questions ?? []).filter((q) => q.type === "text");
  const box = (label: RegExp) => boxes.find((q) => label.test(q.label));
  const summary = box(/summary/i);
  const strengths = box(/strength/i);
  const concerns = box(/improvement|concern|weakness/i);
  if (!summary || !strengths || !concerns) return { ok: false, reason: "the scorecard in Dover no longer has Summary, Strengths and Areas for Improvement." };
  const saved = await call<DoverForm>("save_feedback_form", {
    ...target,
    answers: [
      { question_id: summary.id, text: text.summary },
      { question_id: strengths.id, text: text.strengths },
      { question_id: concerns.id, text: text.concerns },
    ].filter((a) => a.text),
    ...(input.rating ? { overall_rating: String(input.rating) } : {}),
    ...(input.thoughts ? { rough_notes: input.thoughts } : {}),
    submit: false,
  });
  return done(saved.feedback_form ?? form);
}
