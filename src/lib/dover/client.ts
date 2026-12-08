import "server-only";
/**
 * Dover public API (ATS Premium): list jobs and add a candidate to a job.
 * It has no way to add notes to an existing candidate, so we add each person
 * once, with the conversation in `additional_comments`. Keys are read by
 * environment variable NAME (any *DOVER_API_KEY), stored per workspace.
 */
const DOVER_API = "https://app.dover.com/api/v1/external";
export const DOVER_KEY_ENV_RE = /^[A-Z0-9_]*DOVER_API_KEY$/;

export function doverKey(keyEnv: string | null | undefined): string | null {
  if (!keyEnv || !DOVER_KEY_ENV_RE.test(keyEnv)) return null;
  return process.env[keyEnv]?.trim() || null;
}

async function doverCall<T>(apiKey: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${DOVER_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => ({}))) as T & { detail?: string; message?: string };
  if (!res.ok) throw new Error(`Dover ${path} failed (${res.status}): ${String(json.detail ?? json.message ?? JSON.stringify(json)).slice(0, 300)}`);
  return json;
}

export type DoverJob = { id: string; title: string };

export async function listDoverJobs(keyEnv: string): Promise<DoverJob[]> {
  const apiKey = doverKey(keyEnv);
  if (!apiKey) throw new Error(`${keyEnv} is not set`);
  const out: DoverJob[] = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const page = await doverCall<{ results?: { id: string; title: string }[]; next?: string | null }>(apiKey, "GET", `/jobs?limit=100&offset=${offset}`);
    out.push(...(page.results ?? []).map((j) => ({ id: String(j.id).toLowerCase(), title: j.title })));
    if (!page.next) break;
  }
  return out;
}

export type DoverCandidate = { jobId: string; firstName: string; lastName: string; email: string | null; linkedInUrl: string | null; comments: string };

/** Adds the candidate to the job as Sourced, in the job's first stage. */
export async function addDoverCandidate(keyEnv: string, c: DoverCandidate): Promise<{ ok: true; message: string } | { ok: false; reason: string }> {
  const apiKey = doverKey(keyEnv);
  if (!apiKey) return { ok: false, reason: `${keyEnv} is not set` };
  const r = await doverCall<{ success?: boolean; message?: string }>(apiKey, "POST", "/add-candidate", {
    channel: "SOURCED",
    job_id: c.jobId,
    candidate_first_name: c.firstName.slice(0, 100),
    candidate_last_name: c.lastName.slice(0, 100),
    ...(c.email ? { candidate_email: c.email } : {}),
    ...(c.linkedInUrl ? { candidate_linkedin_url: c.linkedInUrl } : {}),
    source: "Recruitcha outreach",
    additional_comments: c.comments.slice(0, 5000),
  });
  return r.success === false ? { ok: false, reason: r.message ?? "Dover refused the candidate" } : { ok: true, message: r.message ?? "added" };
}
