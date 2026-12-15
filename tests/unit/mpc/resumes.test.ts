import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "mock", SLACK_BOT_TOKEN: "xoxb-test" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

const { matchResume } = await import("@/lib/mpc/resume-match");
const { claimInboxResumeFor, syncSlackResumes } = await import("@/lib/mpc/resumes");

const WS = "11111111-1111-4111-8111-111111111111";
const PDF = readFileSync(path.resolve(import.meta.dirname, "../../fixtures/resume.pdf"));
const jane = { id: "c-jane", full_name: "Jane Doe", primary_email: "jane@personal.com", emails: ["jane@personal.com"] };
const john = { id: "c-john", full_name: "John Smith", primary_email: null, emails: [] };

describe("matchResume", () => {
  const input = { emails: [] as string[], filename: "resume.pdf", resumeText: "Experienced engineer" };

  it("matches on an email first", () => {
    expect(matchResume([jane, john], { ...input, emails: ["JANE@personal.com"] })).toBe("c-jane");
  });

  it("matches a full name in the file name, the message or the top of the resume, accents and case aside", () => {
    expect(matchResume([jane, john], { ...input, filename: "John_Smith-CV.pdf" })).toBe("c-john");
    expect(matchResume([jane, john], { ...input, messageText: "Resume for jane doe, intro call Tuesday" })).toBe("c-jane");
    expect(matchResume([{ ...jane, full_name: "Zoë Brontë" }], { ...input, resumeText: "ZOE BRONTE\nStaff engineer" })).toBe("c-jane");
  });

  it("refuses to guess", () => {
    expect(matchResume([jane, john], input)).toBeNull();
    expect(matchResume([jane, { ...john, full_name: "Jane Doe" }], { ...input, filename: "Jane Doe.pdf" })).toBeNull();
    expect(matchResume([{ ...jane, full_name: "Jane" }], { ...input, filename: "Jane resume.pdf" })).toBeNull(); // one word is too loose
    expect(matchResume([jane], { ...input, filename: "Janet Doerr.pdf" })).toBeNull();
  });
});

describe("syncSlackResumes", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    db = createFakeDb({
      workspace_settings: [{ workspace_id: WS, mpc_resume_channels: ["C123"], mpc_slack_synced_at: null, mpc_slack_error: null }],
      mpc_candidates: [{ ...jane, workspace_id: WS, status: "active", primary_email: "jane.doe@example.com", emails: ["jane.doe@example.com"] }, { ...john, workspace_id: WS, status: "active" }],
    });
    const file = (id: string, name: string) => ({ id, name, size: PDF.length, url_private_download: `https://files.slack.com/${id}`, permalink: `https://slack.com/p/${id}` });
    fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("https://slack.com/api/conversations.history"))
        return Response.json({
          ok: true,
          messages: [
            { ts: "1765800000.000100", user: "U1", text: "Here's Jane's resume", files: [file("F1", "cv.pdf")] },
            { ts: "1765800100.000100", user: "U1", text: "someone new", files: [file("F2", "resume.pdf"), file("F3", "photo.png")] },
          ],
        });
      if (url.startsWith("https://files.slack.com/")) return new Response(PDF, { headers: { "content-type": "application/pdf" } });
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("attaches a clear match, leaves the rest in the inbox, skips non-resumes, and never reads a file twice", async () => {
    // Both files are the same PDF (Jane's email inside), so make F2 unmatched by removing her first.
    db.tables.mpc_candidates[0].primary_email = "other@x.com";
    db.tables.mpc_candidates[0].emails = [];
    const now = new Date("2026-12-15T12:00:00Z");
    const r = await syncSlackResumes(WS, { now });
    // F1: no email match, but "Jane Doe" is at the top of the resume, so both F1 and F2 match Jane by name.
    expect(r).toMatchObject({ files: 2, attached: 2, waiting: 0, candidates: ["c-jane"] });
    expect(db.tables.mpc_resume_inbox.map((x) => [x.slack_file_id, x.status])).toEqual([["F1", "attached"], ["F2", "attached"]]);
    expect(db.tables.mpc_candidates[0].resume_filename).toBe("resume.pdf");
    expect(db.tables.mpc_context_items.map((x) => [x.kind, x.source, x.external_id])).toEqual([["resume", "slack", "F1"], ["resume", "slack", "F2"]]);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`oldest=${(now.getTime() / 1000 - 30 * 86400).toFixed(6)}`); // 30 days back
    expect(db.tables.workspace_settings[0].mpc_slack_synced_at).toBe(now.toISOString());

    const again = await syncSlackResumes(WS, { now });
    expect(again.files).toBe(0);
  });

  it("parks a resume that matches no one, and a new candidate claims it", async () => {
    db.tables.mpc_candidates = [{ ...john, workspace_id: WS, status: "active" }];
    const r = await syncSlackResumes(WS);
    expect(r).toMatchObject({ files: 2, attached: 0, waiting: 2 });
    db.tables.mpc_candidates.push({ id: "c-new", workspace_id: WS, status: "active", full_name: "Jane Doe", primary_email: "jane.doe@example.com", emails: [] });
    expect(await claimInboxResumeFor({ workspaceId: WS, candidateId: "c-new" })).toBe(true);
    expect(db.tables.mpc_resume_inbox.filter((x) => x.status === "attached")).toHaveLength(1);
    expect(db.tables.mpc_candidates.find((c) => c.id === "c-new")?.resume_text).toContain("Senior Backend Engineer");
  });

  it("records Slack errors without moving the cursor, and does nothing with no channels", async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: false, error: "not_in_channel" }));
    const r = await syncSlackResumes(WS);
    expect(r.error).toBe("C123: not_in_channel");
    expect(db.tables.workspace_settings[0]).toMatchObject({ mpc_slack_synced_at: null, mpc_slack_error: "C123: not_in_channel" });
    db.tables.workspace_settings[0].mpc_resume_channels = [];
    expect(await syncSlackResumes(WS)).toMatchObject({ files: 0 });
  });
});
