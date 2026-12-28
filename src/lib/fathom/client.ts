import "server-only";
/**
 * Minimal Fathom API client (https://developers.fathom.ai). Lists recorded calls with their
 * transcripts, and registers the webhook for new ones. Limits: 60 calls a minute, and 30 a minute for requests that carry
 * transcripts (sometimes as low as 5), so callers page slowly and stop on 429.
 */
import { env } from "@/lib/env";

const BASE = "https://api.fathom.ai/external/v1";
const TIMEOUT_MS = 30_000;

export class FathomError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "FathomError";
  }
}

export type FathomInvitee = { name: string | null; email: string | null; email_domain: string | null; is_external: boolean };
export type FathomTranscriptItem = { speaker: { display_name: string; matched_calendar_invitee_email: string | null }; text: string; timestamp: string };
export type FathomMeeting = {
  title: string;
  meeting_title: string | null;
  recording_id: number;
  url: string;
  share_url: string;
  created_at: string;
  scheduled_start_time: string | null;
  recording_start_time: string | null;
  recording_end_time: string | null;
  calendar_invitees_domains_type: "only_internal" | "one_or_more_external";
  recorded_by: { name: string; email: string; email_domain: string; team: string | null };
  calendar_invitees: FathomInvitee[];
  transcript?: FathomTranscriptItem[] | null;
  default_summary?: { template_name: string | null; markdown_formatted: string | null } | null;
};

type Fetch = typeof fetch;

export class FathomClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: Fetch = fetch,
  ) {}

  static fromEnv(): FathomClient | null {
    const key = env().RECRUITCHA_FATHOM_API_KEY || env().FATHOM_API_KEY;
    return key ? new FathomClient(key) : null;
  }

  /** One page of calls with at least one outside invitee, newest first, transcripts included. */
  async listExternalMeetings(args: { createdAfter?: string; cursor?: string | null }): Promise<{ items: FathomMeeting[]; nextCursor: string | null }> {
    const q = new URLSearchParams({ calendar_invitees_domains_type: "one_or_more_external", include_transcript: "true", include_summary: "true" });
    if (args.createdAfter) q.set("created_after", args.createdAfter);
    if (args.cursor) q.set("cursor", args.cursor);
    const json = await this.get<{ items?: FathomMeeting[]; next_cursor?: string | null }>("/meetings", `?${q}`);
    return { items: json.items ?? [], nextCursor: json.next_cursor ?? null };
  }

  /** One call's transcript, line by line with timestamps. */
  async getTranscript(recordingId: number): Promise<FathomTranscriptItem[]> {
    const json = await this.get<{ transcript?: FathomTranscriptItem[] | null }>(`/recordings/${recordingId}/transcript`);
    return json.transcript ?? [];
  }

  /** Sends each finished recording of the key's owner to `url`. The secret is only ever returned here. */
  async createWebhook(url: string): Promise<{ id: string; secret: string }> {
    const res = await this.send("POST", "/webhooks", { destination_url: url, triggered_for: ["my_recordings"], include_transcript: true });
    return (await res.json()) as { id: string; secret: string };
  }

  async deleteWebhook(id: string): Promise<void> {
    await this.send("DELETE", `/webhooks/${encodeURIComponent(id)}`);
  }

  private async get<T>(path: string, query = ""): Promise<T> {
    return (await (await this.send("GET", `${path}${query}`)).json()) as T;
  }

  private async send(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetcher(`${BASE}${path}`, {
        method,
        headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new FathomError(`Fathom unreachable: ${(e as Error).message}`, null, true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new FathomError(`Fathom ${method} ${path.split("?")[0]} failed (${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`, res.status, res.status === 429 || res.status >= 500);
    }
    return res;
  }
}

/** "Name: text" lines, one per turn, with consecutive lines from the same speaker joined. */
export function transcriptToText(items: FathomTranscriptItem[] | null | undefined): string {
  const out: string[] = [];
  let last = "";
  for (const t of items ?? []) {
    const who = t.speaker?.display_name?.trim() || "Speaker";
    const text = t.text?.trim();
    if (!text) continue;
    if (who === last && out.length) out[out.length - 1] += ` ${text}`;
    else out.push(`${who}: ${text}`);
    last = who;
  }
  return out.join("\n");
}

/** Who the call was with: the outside invitee who spoke most (else the first outside invitee). */
export function pickInterviewee(m: FathomMeeting): { name: string | null; email: string | null } {
  const external = m.calendar_invitees.filter((i) => i.is_external);
  if (external.length) {
    const words = new Map<string, number>();
    for (const t of m.transcript ?? []) {
      const email = t.speaker?.matched_calendar_invitee_email?.toLowerCase();
      if (email) words.set(email, (words.get(email) ?? 0) + (t.text?.split(/\s+/).length ?? 0));
    }
    const best = [...external].sort((a, b) => (words.get(b.email?.toLowerCase() ?? "") ?? 0) - (words.get(a.email?.toLowerCase() ?? "") ?? 0))[0];
    return { name: best.name?.trim() || null, email: best.email?.toLowerCase() || null };
  }
  // Impromptu calls have no outside invitee: the name the recruiter gave the call in Fathom
  // ("Frank Lou (procense swe)"), else the speaker who talked most and isn't on our side.
  return { name: nameFromTitle(m) ?? speakerInterviewee(m), email: null };
}

const NOT_A_NAME = /\b(meeting|call|sync|interview|screen|screening|intro|chat|catch ?up|impromptu|zoom|google|meet|teams|huddle|standup|recruitcha|weekly|daily|demo|review|test)\b/i;

/** "Frank Lou (procense swe)" or "Drew <> Frank Lou" -> "Frank Lou"; null when the title isn't a person. */
export function nameFromTitle(m: Pick<FathomMeeting, "title" | "meeting_title" | "recorded_by" | "calendar_invitees">): string | null {
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
  const ours = new Set([norm(m.recorded_by?.name), ...m.calendar_invitees.filter((i) => !i.is_external).map((i) => norm(i.name))].filter(Boolean));
  const ourFirst = new Set([...ours].map((n) => n.split(/\s+/)[0]));
  for (const raw of [m.title, m.meeting_title]) {
    const head = (raw ?? "").replace(/[([{].*$/, "").trim();
    if (!head) continue;
    for (const part of head.split(/\s*(?:<>|\/|\||\s[x&+-]\s|\s(?:and|with)\s|:)\s*/i)) {
      const name = part.trim().replace(/[.,;]+$/, "");
      const words = name.split(/\s+/);
      if (!name || NOT_A_NAME.test(name) || /\d/.test(name) || words.length > 4) continue;
      if (!words.every((w) => /^\p{L}[\p{L}'.-]*$/u.test(w))) continue;
      if (ours.has(norm(name)) || (words.length === 1 && ourFirst.has(norm(name)))) continue;
      return name;
    }
  }
  return null;
}

const GENERIC_SPEAKER = /^(speaker|participant|guest|unknown)\b/i;

function speakerInterviewee(m: FathomMeeting): string | null {
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
  const ours = new Set([norm(m.recorded_by?.name), ...m.calendar_invitees.filter((i) => !i.is_external).map((i) => norm(i.name))].filter(Boolean));
  const ourEmails = new Set([norm(m.recorded_by?.email), ...m.calendar_invitees.filter((i) => !i.is_external).map((i) => norm(i.email))].filter(Boolean));
  const words = new Map<string, number>();
  for (const t of m.transcript ?? []) {
    const name = t.speaker?.display_name?.trim();
    if (!name || GENERIC_SPEAKER.test(name) || ours.has(norm(name))) continue;
    if (ourEmails.has(norm(t.speaker?.matched_calendar_invitee_email))) continue;
    words.set(name, (words.get(name) ?? 0) + (t.text?.split(/\s+/).length ?? 0));
  }
  return [...words].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
