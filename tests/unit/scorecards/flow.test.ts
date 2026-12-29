/** The whole flow through both webhook routes, with Slack, Fathom, Ashby, Dover, Atlas and Claude faked at the edge. */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signFathomPayload } from "@/lib/fathom/webhook-signature";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const FATHOM_SECRET = `whsec_${Buffer.from("fathom-test").toString("base64")}`;
const ENV: Record<string, string | undefined> = { SLACK_SIGNING_SECRET: "slack-test", SLACK_BOT_TOKEN: "xoxb-test", SLACK_UNIBOX_CHANNEL: "#unibox", SCORECARD_SLACK_USER_ID: "UREC", FATHOM_WEBHOOK_SECRET: FATHOM_SECRET, FATHOM_API_KEY: "k" };
let pending: Promise<unknown>[] = [];
const parse = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ audit: async () => {}, recordActivity: async () => {}, notifyWorkspace: async () => {} }));
vi.mock("@/lib/env", () => ({ env: () => ENV, appUrl: (p: string) => p }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void pending.push(Promise.resolve(fn())) }));
vi.mock("@anthropic-ai/sdk", () => {
  class Anthropic {
    static APIError = class extends Error {};
    beta = { messages: { parse } };
  }
  return { default: Anthropic };
});

type DoverQuestion = { id: string; label: string; type: string; answer: { text: string } | null };
let dover: { calls: { tool: string; args: Record<string, unknown> }[]; candidates: Record<string, unknown>[]; interviews: { id: string; name: string }[]; questions: DoverQuestion[] };
vi.mock("@/lib/dover/mcp", () => ({
  withDover: async (_ws: string, fn: (call: unknown) => unknown) =>
    fn(async (tool: string, args: Record<string, unknown>) => {
      dover.calls.push({ tool, args });
      if (tool === "find_candidate") return { candidates: dover.candidates.filter((c) => c.job_id === args.job_id && (args.email ? c.email === args.email : true)) };
      if (tool === "get_candidate") return { candidate: { linkedin_data: { url: "https://www.linkedin.com/in/jane" } } };
      if (tool === "list_candidate_interviews") return { interviews: dover.interviews };
      const form = { id: "form-1", state: "pending", url: "https://app.dover.com/form-1", questions: dover.questions };
      if (tool === "get_feedback_form" || tool === "save_feedback_form") return { feedback_form: form };
      throw new Error(`unexpected ${tool}`);
    }),
}));

// Atlas's own client, with its key read stubbed out.
vi.mock("@/lib/atlas/sync", async () => {
  const { AtlasClient } = await import("@/lib/atlas/client");
  return { atlasClientFor: async () => ({ client: new AtlasClient("atlas-test", "rec@example.com"), candidateListId: null, contactListId: null }) };
});
let atlas: { people: { id: string; email: string; linkedin: string }[]; notes: { id: string; personId: string; text: string }[] };

const slackRoute = await import("@/app/api/webhooks/slack/route");
const fathomRoute = await import("@/app/api/webhooks/fathom/route");
const { sweepScorecards, reminderHours } = await import("@/lib/scorecards/flow");

const BIOS = "C0D07USMLTZ";
type Call = { url: string; body: Record<string, unknown>; auth: string };
let calls: Call[] = [];
let ashby: Record<string, unknown>[] = [];
let slackPost: (body: Record<string, unknown>) => unknown;
const to = (part: string) => calls.filter((c) => c.url.includes(part));

vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
  const body = init.body ? JSON.parse(String(init.body)) : {};
  calls.push({ url: String(url), body, auth: String((init.headers as Record<string, string>)?.Authorization ?? "") });
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  if (url.includes("chat.postMessage")) return json(slackPost(body));
  if (url.includes("slack.com")) return json({ ok: true });
  if (url.includes("recruitwithatlas.com")) {
    const { pathname, searchParams: q } = new URL(url);
    if (pathname.endsWith("/people/search")) return json({ data: atlas.people.filter((p) => p.email === q.get("emails") || p.linkedin === q.get("linkedinUrls")).map(({ id }) => ({ id })) });
    if (pathname.endsWith("/people/notes/lookup")) return json({ data: atlas.notes.filter((n) => body.personIds.includes(n.personId)) });
    if (pathname.endsWith("/people/notes")) {
      atlas.notes.push({ id: "atlas-note", personId: body.personId, text: body.note });
      return json({ data: { id: "atlas-note" } });
    }
    const p = atlas.people.find((x) => pathname.endsWith(x.id))!;
    return json({ data: { id: p.id, identities: [{ type: "linkedin", value: p.linkedin }] } });
  }
  if (url.includes("/transcript")) return json({ transcript: [{ speaker: { display_name: "Jane Doe" }, text: "I rebuilt the billing pipeline.", timestamp: "00:04:04" }] });
  if (url.includes("candidate.search")) return json({ success: true, results: ashby.filter((c) => (body.email ? (c.primaryEmailAddress as { value: string }).value === body.email : c.name === body.name)) });
  if (url.includes("candidate.createNote")) return json({ success: true, results: { id: "note-1" } });
  throw new Error(`unexpected ${url}`);
});

const MEETING = {
  title: "Andy / Jane Doe", meeting_title: null, recording_id: 77, url: "https://fathom.video/calls/77", share_url: "https://fathom.video/share/abc", created_at: "2026-12-18T17:25:00Z",
  scheduled_start_time: null, recording_start_time: "2026-12-18T17:00:00Z", recording_end_time: "2026-12-18T17:20:00Z", calendar_invitees_domains_type: "one_or_more_external",
  recorded_by: { name: "Sam Recorder", email: "sam@example.com", email_domain: "example.com", team: null },
  calendar_invitees: [{ name: "Jane Doe", email: "jane@example.org", email_domain: "example.org", is_external: true }],
};

async function settle() {
  while (pending.length) await Promise.all(pending.splice(0));
}
async function fathom(meeting: unknown = MEETING, secret = FATHOM_SECRET) {
  const body = JSON.stringify(meeting);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fathomRoute.POST(new Request("https://app/api/webhooks/fathom", { method: "POST", body, headers: { "webhook-id": "m1", "webhook-timestamp": ts, "webhook-signature": `v1,${signFathomPayload(secret, "m1", ts, body)}` } }));
  await settle();
  return res;
}
async function slack(payload: Record<string, unknown>) {
  const body = "payload=" + encodeURIComponent(JSON.stringify({ user: { id: "UREC" }, trigger_id: "t", response_url: "https://hooks.slack.com/actions/x", ...payload }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", "slack-test").update(`v0:${ts}:${body}`).digest("hex");
  const res = await slackRoute.POST(new Request("https://app/api/webhooks/slack", { method: "POST", body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": sig } }));
  await settle();
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
const row = () => db.tables.call_scorecards[0] as Record<string, unknown> & { id: string; version: number };
const click = (action: string, over: Record<string, unknown> = {}, version = row().version) => slack({ type: "block_actions", actions: [{ action_id: `scorecard_${action}`, value: `${row().id}:${version}` }], ...over });
const values = (over: Record<string, unknown> = {}) => ({
  name: { v: { value: "Jane Doe" } }, role: { v: { selected_option: { value: "Full Stack Engineer" } } }, verdict: { v: { selected_option: { value: "send_mike" } } }, thoughts: { v: { value: "Great on data pipelines" } }, linkedin: { v: { value: "" } }, ...over,
});
const submit = (vals: Record<string, unknown> = values(), version = row().version, client = "healthleap") => slack({ type: "view_submission", view: { callback_id: "scorecard_form", private_metadata: JSON.stringify({ v: `${row().id}:${version}`, client }), state: { values: vals } } });

beforeEach(() => {
  calls = [];
  pending = [];
  process.env.HEALTHLEAP_ASHBY_API_KEY = "ashby-test";
  delete ENV.SCORECARD_SLACK_USER_TOKEN;
  ENV.SCORECARD_SLACK_USER_ID = "UREC";
  // Columns the database fills in by default.
  db = createFakeDb({ call_scorecards: [], mpc_interviews: [] });
  const from = db.client.from.bind(db.client);
  db.client.from = ((t: string) => {
    const b = from(t);
    if (t !== "call_scorecards") return b;
    const insert = b.insert.bind(b);
    b.insert = ((r: object) => insert({ status: "offered", version: 0, client: null, slack_ts: null, ats_note_id: null, ats_error: null, rating: null, status_changed_at: new Date().toISOString(), ...r })) as never;
    return b;
  }) as never;
  slackPost = (b) => ({ ok: true, channel: b.channel === "UREC" ? "DREC" : b.channel, ts: `ts-${calls.length}` });
  ashby = [{ id: "11111111-1111-4111-8111-111111111111", name: "Jane Doe", primaryEmailAddress: { value: "jane@example.org" }, profileUrl: "https://app.ashbyhq.com/c/1", source: { title: "Referral" }, socialLinks: [{ url: "https://linkedin.com/in/jane" }] }];
  atlas = { people: [{ id: "p-jane", email: "jane@example.org", linkedin: "linkedin.com/in/jane" }], notes: [] };
  dover = {
    calls: [],
    candidates: [
      { id: "d-other", name: "Jane Doe", email: null, job_id: "daccd58d-3763-4f51-9cec-63ae2bd9fb05", url: "https://app.dover.com/other" },
      { id: "d-swe", name: "Jane Doe", email: null, job_id: "0a99223c-091f-489d-96af-eb954027b1c0", url: "https://app.dover.com/swe" },
    ],
    interviews: [{ id: "i-sys", name: "System design" }, { id: "i-rec", name: "Recruiter screen (Andy)" }],
    questions: ["Summary", "Strengths", "Areas for Improvement"].map((label) => ({ id: `q-${label}`, label, type: "text", answer: null })),
  };
  parse.mockReset();
  parse.mockResolvedValue({ stop_reason: "end_turn", parsed_output: { background: ["Backend engineer"], strongest_signal: ["Rebuilt billing [4:04]", "Made up [9:09]"], concerns: ["Short tenure"], target_comp: ["$200K"], work_auth: [], why: [], suggestion_reason: "Real depth." } });
});

describe("post-call scorecards", () => {
  it("goes from Fathom's ping to a draft in the bios channel, then to the client and Ashby once approved", async () => {
    expect(await (await fathom()).json()).toEqual({ ok: true, duplicate: false });
    expect(to("chat.postMessage")[0].body.channel).toBe("UREC");
    expect(row()).toMatchObject({ slack_channel: "DREC", candidate_name: "Jane Doe", duration_seconds: 1200 });

    await click("start_healthleap");
    expect(to("views.open")).toHaveLength(1);
    expect(await submit()).toBeNull();
    expect(row()).toMatchObject({ status: "draft", ats_match: "email", linkedin_url: "https://linkedin.com/in/jane" });
    expect(row().body).toContain("Rebuilt billing [4:04]");
    expect(row().body).not.toContain("9:09");
    const prompt = parse.mock.calls[0][0].messages[0].content as string;
    expect(prompt).toContain("Great on data pipelines");
    expect(prompt).toContain("[4:04] Jane Doe: I rebuilt the billing pipeline.");
    // The draft and its buttons are in the bios channel, the DM links there, and the client has nothing yet.
    expect(to("chat.postMessage").map((c) => c.body.channel)).toEqual(["UREC", BIOS]);
    expect(JSON.stringify(to("chat.postMessage")[1].body.blocks)).toContain("scorecard_post");
    expect(to("chat.update").at(-1)!.body).toMatchObject({ channel: "DREC", text: expect.stringContaining(`archives/${BIOS}/p`) });
    expect(row()).toMatchObject({ slack_channel: BIOS });
    expect(to("createNote")).toHaveLength(0);

    ENV.SCORECARD_SLACK_USER_TOKEN = "xoxp-me";
    await click("post");
    const post = to("chat.postMessage")[2];
    expect(post.body.channel).toBe("C0C52TTNLJC");
    expect(post.auth).toBe("Bearer xoxp-me");
    expect(post.body.text).toContain("(<https://fathom.video/share/abc?timestamp=244|4:04>)");
    expect(post.body.text).toContain("Send to <@U0BG0URP4H0> for system design. Real depth.");
    expect(post.body.blocks).toMatchObject([{ type: "rich_text" }]);
    expect(to("createNote")).toHaveLength(1);
    expect(row()).toMatchObject({ status: "posted", ats_note_id: "note-1", ats_error: null });

    expect(to("chat.update").at(-1)!.body).toMatchObject({ channel: BIOS, text: "Approved: Jane Doe" });

    await click("post");
    expect(to("chat.postMessage")).toHaveLength(3);
  });

  it("writes nothing until the form is sent", async () => {
    await fathom();
    await click("start_healthleap");
    await sweepScorecards();
    expect(parse).not.toHaveBeenCalled();
    expect(row().status).toBe("offered");
    expect(to("chat.postMessage").map((c) => c.body.channel)).toEqual(["UREC"]);
  });

  it("offers N/A for calls that aren't for a client: no form, no bio, and it can be undone", async () => {
    await fathom();
    expect(JSON.stringify(to("chat.postMessage")[0].body.blocks)).toContain('"N/A"');
    await click("skip");
    expect(row().status).toBe("skipped");
    expect(await sweepScorecards()).toMatchObject({ offered: 0, reminded: 0 });
    expect(to("views.open")).toHaveLength(0);
    expect(parse).not.toHaveBeenCalled();
    expect(to("chat.postMessage")).toHaveLength(1);
    await click("start_healthleap");
    expect(to("views.open")).toHaveLength(1);
  });

  it("keeps the draft when the bios channel refuses it, and sends it once from the DM's button", async () => {
    slackPost = (b) => (b.channel === BIOS ? { ok: false, error: "not_in_channel" } : { ok: true, channel: "DREC", ts: "1.1" });
    await fathom();
    await submit();
    expect(row()).toMatchObject({ status: "draft", slack_channel: "DREC", error: expect.stringContaining("Invite the bot") });
    expect(JSON.stringify(to("chat.update").at(-1)!.body)).toContain("scorecard_share");
    await click("post");
    expect(row().status).toBe("draft");
    slackPost = (b) => ({ ok: true, channel: b.channel, ts: "2.2" });
    await click("share");
    expect(row()).toMatchObject({ slack_channel: BIOS, slack_ts: "2.2", error: null });
    await click("share");
    expect(to("chat.postMessage").filter((c) => c.body.channel === BIOS)).toHaveLength(2);
  });

  it("rejects unsigned pings, ignores repeats and internal calls, and does nothing when off", async () => {
    expect((await fathom(MEETING, `whsec_${Buffer.from("other").toString("base64")}`)).status).toBe(401);
    await fathom({ ...MEETING, recording_id: 5, title: "Weekly sync", calendar_invitees: [] });
    expect(db.tables.call_scorecards).toHaveLength(0);
    await fathom();
    expect(await (await fathom()).json()).toMatchObject({ duplicate: true });
    expect(to("chat.postMessage")).toHaveLength(1);
    ENV.SCORECARD_SLACK_USER_ID = undefined;
    expect(await (await fathom({ ...MEETING, recording_id: 6 })).json()).toMatchObject({ ignored: "scorecards are off" });
  });

  it("lets only the recruiter act, and shows form mistakes", async () => {
    await fathom();
    await click("start_healthleap", { user: { id: "UOTHER" } });
    expect(to("views.open")).toHaveLength(0);
    expect(await submit(values({ thoughts: { v: { value: " " } }, linkedin: { v: { value: "nope" } } }))).toMatchObject({ response_action: "errors", errors: { thoughts: expect.any(String), linkedin: expect.any(String) } });
    expect(row().status).toBe("offered");
  });

  it("won't post an outdated card, or write twice from one form", async () => {
    await fathom();
    await submit();
    await click("post", {}, 0);
    expect(row().status).toBe("draft");
    expect(await submit(values(), 0)).toMatchObject({ response_action: "errors" });
    expect(parse).toHaveBeenCalledTimes(1);
    const version = row().version;
    await slack({ type: "view_submission", view: { callback_id: "scorecard_edit_form", private_metadata: JSON.stringify({ v: `${row().id}:${version}` }), state: { values: { body_0: { v: { value: "*Background*\n• Edited" } } } } } });
    expect(row()).toMatchObject({ body: "*Background*\n• Edited", version: version + 1 });
    await click("post", {}, version);
    expect(to("chat.postMessage")).toHaveLength(2);
  });

  it("keeps the notes when writing fails, and tries again", async () => {
    await fathom();
    parse.mockResolvedValueOnce({ stop_reason: "refusal", parsed_output: null });
    await submit();
    expect(row()).toMatchObject({ status: "failed", thoughts: "Great on data pipelines" });
    await click("redo");
    expect(JSON.stringify(to("views.open")[0].body)).toContain("Great on data pipelines");
    await submit();
    expect(row().status).toBe("draft");
  });

  it("never reposts by itself when Slack's answer is unclear, and says when it was refused", async () => {
    await fathom();
    await submit();
    slackPost = () => ({});
    await click("post");
    expect(row()).toMatchObject({ status: "draft", error: expect.stringContaining("didn't confirm") });
    slackPost = () => ({ ok: false, error: "not_in_channel" });
    await click("post");
    expect(row()).toMatchObject({ status: "draft", error: expect.stringContaining("not_in_channel") });
    expect(to("createNote")).toHaveLength(0);
  });

  it("doesn't create someone missing from Ashby: it says so, and a retry adds the note once they're there", async () => {
    const jane = ashby.pop()!;
    await fathom();
    await submit();
    await click("post");
    expect(row()).toMatchObject({ status: "posted", ats_error: expect.stringContaining("aren't in Ashby") });
    ashby = [{ ...jane, primaryEmailAddress: { value: "other@example.org" } }];
    await click("retry_ats");
    expect(row()).toMatchObject({ ats_note_id: "note-1", ats_error: null });
    await click("retry_ats");
    expect(to("createNote")).toHaveLength(1);
  });

  it("sweeps up missed calls, stuck work and unposted drafts", async () => {
    const now = new Date("2026-12-18T20:00:00Z"); // Friday, 2pm Central
    db.tables.mpc_interviews = [{ fathom_recording_id: 88, title: "x", occurred_at: "2026-12-18T17:00:00Z", duration_seconds: 60, interviewee_name: "Lee Ray", interviewee_email: null, share_url: "https://fathom.video/share/x" }];
    expect(await sweepScorecards(now)).toMatchObject({ offered: 1 });
    expect(await sweepScorecards(now)).toMatchObject({ offered: 0 });
    Object.assign(row(), { status: "writing", client: "healthleap", status_changed_at: "2026-12-18T19:00:00Z" });
    expect(await sweepScorecards(now)).toMatchObject({ unstuck: 1 });
    expect(row().status).toBe("failed");
    Object.assign(row(), { status: "draft", body: "x", slack_channel: "DREC", status_changed_at: "2026-12-18T16:00:00Z" });
    // Its draft never reached the bios channel, so that comes first.
    expect(await sweepScorecards(now)).toMatchObject({ unstuck: 1 });
    expect(row().slack_channel).toBe(BIOS);
    row().status_changed_at = "2026-12-18T16:00:00Z";
    expect(await sweepScorecards(now)).toMatchObject({ reminded: 1 });
    expect(await sweepScorecards(now)).toMatchObject({ reminded: 0 });
    expect(reminderHours(new Date("2026-12-19T20:00:00Z"))).toBe(false);
    expect(reminderHours(new Date("2026-12-18T12:30:00Z"))).toBe(false);
  });

  describe("for Procense", () => {
    const form = (over: Record<string, unknown> = {}) => values({ role: { v: { selected_option: { value: "Sr. Full Stack Engineer" } } }, verdict: { v: { selected_option: { value: "proceed" } } }, rating: { v: { selected_option: { value: "3" } } }, ...over });
    const saves = () => dover.calls.filter((c) => c.tool === "save_feedback_form");

    it("posts the bio and drafts the Dover scorecard on that role's job, without touching Ashby", async () => {
      await fathom();
      await click("start_procense");
      expect(JSON.stringify(to("views.open")[0].body)).toContain("Overall rating");
      expect(await submit(form({ rating: {} }), undefined, "procense")).toMatchObject({ errors: { rating: expect.any(String) } });
      await submit(form(), undefined, "procense");
      expect(row()).toMatchObject({ status: "draft", rating: 3, ats_candidate_id: "d-swe", ats_match: "name" });
      expect(parse.mock.calls[0][0].messages[0].content).not.toContain("Healthleap");

      await click("post");
      const text = to("chat.postMessage")[2].body.text as string;
      expect(to("chat.postMessage")[2].body.channel).toBe("C0CR3CABX60");
      expect(text).toContain("Sr. Full Stack Engineer (Proceed, 3/4)*");
      expect(text).toContain("<https://app.dover.com/swe|Dover profile>");
      expect(text).toContain("Proceed to <@U0BEXDWF05A> for the hiring manager interview. Real depth.");
      expect(saves()).toHaveLength(1);
      expect(saves()[0].args).toMatchObject({ candidate_id: "d-swe", interview_id: "i-rec", overall_rating: "3", submit: false, rough_notes: "Great on data pipelines" });
      expect(row()).toMatchObject({ status: "posted", ats_note_id: "form-1", ats_note_url: "https://app.dover.com/form-1" });
      expect(to("ashbyhq")).toHaveLength(0);
    });

    it("leaves a scorecard alone that already has notes, and doesn't save its own twice", async () => {
      dover.questions[0].answer = { text: "My own notes" };
      await fathom();
      await submit(form(), undefined, "procense");
      await click("post");
      expect(row()).toMatchObject({ status: "posted", ats_error: expect.stringContaining("already has notes") });
      dover.questions[0].answer = { text: "Recruiter screen: https://fathom.video/share/abc" };
      await click("retry_ats");
      expect(row()).toMatchObject({ ats_note_id: "form-1", ats_error: null });
      expect(saves()).toHaveLength(0);
    });

    it("says what to fix when Dover has no recruiter screen, or two people with the name", async () => {
      dover.interviews = [];
      await fathom();
      await submit(form(), undefined, "procense");
      await click("post");
      expect(row().ats_error).toContain("no recruiter screen");
      dover.candidates.push({ ...dover.candidates[1], id: "d-twin" });
      await fathom({ ...MEETING, recording_id: 78 });
      db.tables.call_scorecards.reverse();
      await submit(form(), undefined, "procense");
      expect(row()).toMatchObject({ status: "draft", ats_candidate_id: null });
    });
  });

  describe("for Recruitcha", () => {
    const form = (over: Record<string, unknown> = {}) => values({ role: { v: { value: "Staff Backend Engineer" } }, verdict: { v: { selected_option: { value: "strong" } } }, ...over });

    it("takes any role, keeps the approved bio in the bios channel, and adds it to Atlas as plain text", async () => {
      await fathom();
      expect(JSON.stringify(to("chat.postMessage")[0].body.blocks)).toMatch(/Healthleap.*Procense.*Recruitcha.*N\/A/);
      await click("start_recruitcha");
      expect(JSON.stringify(to("views.open")[0].body)).toContain("Senior Backend Engineer");
      expect(await submit(form({ role: { v: { value: " " } } }), undefined, "recruitcha")).toMatchObject({ errors: { role: expect.any(String) } });
      await submit(form(), undefined, "recruitcha");
      expect(row()).toMatchObject({ status: "draft", role: "Staff Backend Engineer", ats_candidate_id: "p-jane", ats_match: "email", linkedin_url: "https://www.linkedin.com/in/jane" });
      expect(atlas.notes).toHaveLength(0);

      await click("post");
      expect(to("chat.postMessage").map((c) => c.body.channel)).toEqual(["UREC", BIOS]);
      expect(atlas.notes).toHaveLength(1);
      expect(atlas.notes[0].text).toMatch(/^Jane Doe: Staff Backend Engineer \(Strong\)\n.*https:\/\/fathom\.video\/share\/abc\n\nBackground\n- Backend engineer/);
      expect(atlas.notes[0].text).not.toContain("*");
      expect(row()).toMatchObject({ status: "posted", ats_note_id: "atlas-note", ats_error: null });
      expect(JSON.stringify(to("chat.update").at(-1)!.body)).toContain("Added to Atlas.");
      expect(to("ashbyhq")).toHaveLength(0);
      expect(dover.calls).toHaveLength(0);
    });

    it("never creates someone in Atlas, and doesn't add its note twice", async () => {
      const people = atlas.people.splice(0);
      await fathom();
      await submit(form(), undefined, "recruitcha");
      await click("post");
      expect(row()).toMatchObject({ status: "posted", ats_error: expect.stringContaining("aren't in Atlas") });
      atlas.people = people;
      atlas.notes.push({ id: "earlier", personId: "p-jane", text: "Recruiter screen: https://fathom.video/share/abc" });
      await click("retry_ats");
      expect(row()).toMatchObject({ ats_note_id: "earlier", ats_error: null });
      expect(atlas.notes).toHaveLength(1);
    });
  });
});
