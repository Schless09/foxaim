import "server-only";
/**
 * Ashby: find (or create) a candidate and add a note. Ported from Wilbur's
 * TamirBox logging. Keys are read by environment variable NAME (any
 * *ASHBY_API_KEY), stored per workspace in Settings.
 */
import { candidateIdFromResults, type AshbyIdentity } from "./match";

const ASHBY_API = "https://api.ashbyhq.com";
export const ASHBY_KEY_ENV_RE = /^[A-Z0-9_]*ASHBY_API_KEY$/;

export function ashbyKey(keyEnv: string | null | undefined): string | null {
  if (!keyEnv || !ASHBY_KEY_ENV_RE.test(keyEnv)) return null;
  return process.env[keyEnv]?.trim() || null;
}

async function ashbyPost(apiKey: string, path: string, body: Record<string, unknown>): Promise<{ results?: unknown }> {
  const res = await fetch(`${ASHBY_API}${path}`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as { success?: boolean; results?: unknown; errors?: unknown; errorInfo?: unknown };
  if (!res.ok || json.success === false) throw new Error(`Ashby ${path} failed (${res.status}): ${JSON.stringify(json.errors ?? json.errorInfo ?? json).slice(0, 300)}`);
  return json;
}

async function findCandidate(apiKey: string, who: AshbyIdentity): Promise<string | null> {
  const json = await ashbyPost(apiKey, "/candidate.search", who.email ? { email: who.email, limit: 5 } : { name: who.name, limit: 10 });
  return candidateIdFromResults(json.results, who);
}

export type AshbyNoteResult = { ok: true; candidateId: string; noteId: string } | { ok: false; skipped?: boolean; reason: string };

/** Adds an HTML note to the candidate (found by email, LinkedIn or exact name; created when missing). */
export async function addCandidateNote(keyEnv: string, who: AshbyIdentity, html: string, createdAt?: string | null): Promise<AshbyNoteResult> {
  const apiKey = ashbyKey(keyEnv);
  if (!apiKey) return { ok: false, skipped: true, reason: `${keyEnv} is not set` };
  if (!who.email && !who.linkedInUrl && !who.name.trim()) return { ok: false, skipped: true, reason: "no email, LinkedIn URL or name" };
  let candidateId = await findCandidate(apiKey, who);
  if (!candidateId) {
    const created = await ashbyPost(apiKey, "/candidate.create", {
      name: who.name.trim() || who.email || "Unknown candidate",
      ...(who.email ? { email: who.email } : {}),
      ...(who.linkedInUrl ? { linkedInUrl: who.linkedInUrl } : {}),
    });
    const id = (created.results as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") return { ok: false, reason: "Ashby did not return a candidate id" };
    candidateId = id;
  }
  const json = await ashbyPost(apiKey, "/candidate.createNote", {
    candidateId,
    note: { type: "text/html", value: html },
    sendNotifications: false,
    isPrivate: false,
    ...(createdAt ? { createdAt } : {}),
  });
  const noteId = (json.results as { id?: unknown } | undefined)?.id;
  return typeof noteId === "string" ? { ok: true, candidateId, noteId } : { ok: false, reason: "Ashby did not return a note id" };
}
