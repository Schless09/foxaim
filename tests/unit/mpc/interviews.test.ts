import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "mock", GEMINI_API_KEY: "test" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
const built = vi.fn();
vi.mock("@/lib/mpc/profile-build", async (orig) => ({ ...(await orig<object>()), buildMpcCandidateProfile: (a: unknown) => built(a) }));

const { FathomClient, nameFromTitle, pickInterviewee, transcriptToText } = await import("@/lib/fathom/client");
const { interviewRow, makeCandidateFromInterview, syncFathomInterviews } = await import("@/lib/mpc/interviews");
const { normalizeMpcCandidateProfile } = await import("@/lib/mpc/candidateProfile");

const WS = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";

function meeting(id: number, over: Record<string, unknown> = {}) {
  return {
    title: "Andy / Jane Doe",
    meeting_title: "Intro call",
    recording_id: id,
    url: `https://fathom.video/calls/${id}`,
    share_url: `https://fathom.video/share/${id}`,
    created_at: "2026-12-10T18:00:00Z",
    scheduled_start_time: "2026-12-10T17:00:00Z",
    recording_start_time: "2026-12-10T17:01:00Z",
    recording_end_time: "2026-12-10T17:31:00Z",
    calendar_invitees_domains_type: "one_or_more_external",
    recorded_by: { name: "Andy", email: "Andy@Recruitcha.com", email_domain: "recruitcha.com", team: null },
    calendar_invitees: [
      { name: "Andy", email: "andy@recruitcha.com", email_domain: "recruitcha.com", is_external: false },
      { name: "Sam Lurker", email: "sam@other.com", email_domain: "other.com", is_external: true },
      { name: "Jane Doe", email: "Jane@Example.com", email_domain: "example.com", is_external: true },
    ],
    transcript: [
      { speaker: { display_name: "Andy", matched_calendar_invitee_email: "andy@recruitcha.com" }, text: "Tell me what you want next.", timestamp: "00:00:05" },
      { speaker: { display_name: "Jane Doe", matched_calendar_invitee_email: "jane@example.com" }, text: "A backend role at a seed startup,", timestamp: "00:00:10" },
      { speaker: { display_name: "Jane Doe", matched_calendar_invitee_email: "jane@example.com" }, text: "remote, at least $180k base.", timestamp: "00:00:15" },
    ],
    default_summary: { template_name: null, markdown_formatted: "## Summary\nJane wants backend." },
    ...over,
  };
}

function fakeFetch(pages: Array<{ items: unknown[]; next_cursor: string | null } | number>) {
  const urls: string[] = [];
  const fetcher = vi.fn(async (url: string) => {
    urls.push(url);
    const p = pages.shift();
    if (typeof p === "number") return new Response("slow down", { status: p });
    return new Response(JSON.stringify(p), { status: 200 });
  });
  return { client: new FathomClient("key", fetcher as unknown as typeof fetch), urls, fetcher };
}

describe("Fathom helpers", () => {
  it("joins a speaker's consecutive lines and picks the outside person who spoke most", () => {
    const m = meeting(1) as never;
    expect(transcriptToText((m as { transcript: never }).transcript)).toBe("Andy: Tell me what you want next.\nJane Doe: A backend role at a seed startup, remote, at least $180k base.");
    expect(pickInterviewee(m)).toEqual({ name: "Jane Doe", email: "jane@example.com" });
  });

  it("on an impromptu call with no outside invitee, names the speaker who isn't on our side", () => {
    const m = meeting(2, {
      title: "Impromptu Google Meet Meeting",
      meeting_title: null,
      recorded_by: { name: "Drew Ryan", email: "drew.ryan@recruitcha.com", email_domain: "recruitcha.com", team: null },
      calendar_invitees: [{ name: "Drew Ryan", email: "drew.ryan@recruitcha.com", email_domain: "recruitcha.com", is_external: false }],
      transcript: [
        { speaker: { display_name: "Drew Ryan", matched_calendar_invitee_email: "drew.ryan@recruitcha.com" }, text: "Where are you at in your search, and what would make a role exciting?", timestamp: "00:00:05" },
        { speaker: { display_name: "Speaker 3", matched_calendar_invitee_email: null }, text: "Sorry, joining late, lots to say here today really.", timestamp: "00:00:08" },
        { speaker: { display_name: "Frank Lou", matched_calendar_invitee_email: null }, text: "Exploring. My current work got repetitive.", timestamp: "00:00:10" },
      ],
    }) as never;
    expect(pickInterviewee(m)).toEqual({ name: "Frank Lou", email: null });
    // A call renamed in Fathom wins over the transcript.
    expect(pickInterviewee({ ...(m as object), title: "Febe Chukwuma (healthleap SWE)" } as never)).toEqual({ name: "Febe Chukwuma", email: null });
    expect(pickInterviewee(meeting(3, { title: "Intro call", meeting_title: null, calendar_invitees: [], transcript: [] }) as never)).toEqual({ name: null, email: null });
  });

  it("reads a person's name out of a Fathom title, and nothing out of a generic one", () => {
    const base = { recorded_by: { name: "Drew Ryan", email: "drew.ryan@recruitcha.com" }, calendar_invitees: [], meeting_title: null } as never;
    const t = (title: string) => nameFromTitle({ ...(base as object), title } as never);
    expect(t("Frank Lou (procense swe)")).toBe("Frank Lou");
    expect(t("Arpita Jaiswal (healthleap data)")).toBe("Arpita Jaiswal");
    expect(t("Drew <> Rohit Sarathy")).toBe("Rohit Sarathy");
    expect(t("Drew Ryan / Kelly Luu")).toBe("Kelly Luu");
    expect(t("Impromptu Google Meet Meeting")).toBeNull();
    expect(t("Impromptu Zoom Meeting")).toBeNull();
    expect(t("Weekly sync")).toBeNull();
    expect(t("")).toBeNull();
  });

  it("turns a meeting into an interview row", () => {
    const row = interviewRow(WS, meeting(7) as never);
    expect(row).toMatchObject({
      fathom_recording_id: 7,
      title: "Andy / Jane Doe",
      occurred_at: "2026-12-10T17:01:00Z",
      duration_seconds: 1800,
      recorded_by_email: "andy@recruitcha.com",
      interviewee_email: "jane@example.com",
      summary_text: "## Summary\nJane wants backend.",
    });
    expect(row.transcript_text).toContain("Jane Doe:");
  });
});

describe("syncFathomInterviews", () => {
  beforeEach(() => {
    db = createFakeDb({ workspace_settings: [{ workspace_id: WS, mpc_enabled: true, mpc_fathom_synced_at: null }] });
  });

  it("pages through external calls with transcripts, keeps decisions, and moves the cursor when done", async () => {
    db.tables.mpc_interviews = [{ id: "x", workspace_id: WS, fathom_recording_id: 1, decision: "not_mpc", title: "old" }];
    const { client, urls } = fakeFetch([
      { items: [meeting(1), meeting(2, { transcript: [] })], next_cursor: "c2" },
      { items: [meeting(3)], next_cursor: null },
    ]);
    const now = new Date("2026-12-15T12:00:00Z");
    const r = await syncFathomInterviews(WS, { client, now });
    expect(r).toEqual({ fetched: 3, saved: 2 });
    expect(urls[0]).toContain("calendar_invitees_domains_type=one_or_more_external");
    expect(urls[0]).toContain("include_transcript=true");
    expect(urls[0]).toContain("created_after=2026-09-16T12%3A00%3A00.000Z"); // 90 days back
    expect(urls[1]).toContain("cursor=c2");
    const rows = db.tables.mpc_interviews;
    expect(rows.map((x) => x.fathom_recording_id).sort()).toEqual([1, 3]);
    expect(rows.find((x) => x.fathom_recording_id === 1)).toMatchObject({ decision: "not_mpc", title: "Andy / Jane Doe" });
    expect(db.tables.workspace_settings[0].mpc_fathom_synced_at).toBe(now.toISOString());
  });

  it("leaves the cursor alone when Fathom refuses mid-way", async () => {
    db.tables.workspace_settings[0].mpc_fathom_synced_at = "2026-12-14T00:00:00Z";
    const { client, urls } = fakeFetch([{ items: [meeting(1)], next_cursor: "c2" }, 429]);
    const r = await syncFathomInterviews(WS, { client });
    expect(r.error).toMatch(/429/);
    expect(r.saved).toBe(1);
    expect(urls[0]).toContain("created_after=2026-12-13T00%3A00%3A00.000Z"); // a day of overlap
    expect(db.tables.workspace_settings[0].mpc_fathom_synced_at).toBe("2026-12-14T00:00:00Z");
  });

  it("does nothing without a Fathom key", async () => {
    expect(await syncFathomInterviews(WS, { client: null })).toMatchObject({ saved: 0, error: expect.stringMatching(/FATHOM_API_KEY/) });
  });
});

describe("Yes, MPC'able", () => {
  beforeEach(() => {
    db = createFakeDb({
      mpc_interviews: [{ ...interviewRow(WS, meeting(9) as never), id: "iv1", decision: "pending", candidate_id: null }],
    });
    built.mockReset();
  });

  it("creates the candidate, files the call, links the interview and saves the profile with its flags", async () => {
    built.mockResolvedValue({
      profile: normalizeMpcCandidateProfile({ current_title: "Backend Engineer", current_company: "Acme" }),
      flags: [{ field: "salary_floor", quote: "at least $180k base", message: "Confirm." }],
      model: "gemini-test",
    });
    const { candidateId } = await makeCandidateFromInterview({ workspaceId: WS, interviewId: "iv1", userId: USER });
    const cand = db.tables.mpc_candidates.find((c) => c.id === candidateId)!;
    expect(cand).toMatchObject({ full_name: "Jane Doe", first_name: "Jane", last_name: "Doe", primary_email: "jane@example.com", title: "Backend Engineer", company_name: "Acme", profile_model: "gemini-test", profile_error: null });
    expect(cand.profile_flags).toHaveLength(1);
    expect(db.tables.mpc_context_items).toEqual([expect.objectContaining({ candidate_id: candidateId, kind: "transcript", source: "fathom", external_id: "9" })]);
    expect(db.tables.mpc_interviews[0]).toMatchObject({ decision: "mpc", candidate_id: candidateId, decided_by: USER });
    expect(built.mock.calls[0][0].transcriptText).toContain("at least $180k base");
  });

  it("reuses a candidate with the same email, and records a failed build instead of throwing", async () => {
    db.tables.mpc_candidates = [{ id: "c-old", workspace_id: WS, full_name: "Jane D.", primary_email: "jane@example.com", resume_text: "RESUME", profile: null }];
    built.mockRejectedValue(new Error("Gemini down"));
    const { candidateId } = await makeCandidateFromInterview({ workspaceId: WS, interviewId: "iv1", userId: USER });
    expect(candidateId).toBe("c-old");
    expect(db.tables.mpc_candidates).toHaveLength(1);
    expect(db.tables.mpc_candidates[0].profile_error).toBe("Gemini down");
    expect(db.tables.mpc_interviews[0].decision).toBe("mpc");
  });
});
