/** The whole flow through both webhook routes, with Slack, Fathom, Ashby and Claude faked at the network. */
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

const slackRoute = await import("@/app/api/webhooks/slack/route");
const fathomRoute = await import("@/app/api/webhooks/fathom/route");
const { sweepScorecards, reminderHours } = await import("@/lib/scorecards/flow");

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
const submit = (vals = values(), version = row().version) => slack({ type: "view_submission", view: { callback_id: "scorecard_form", private_metadata: JSON.stringify({ v: `${row().id}:${version}`, client: "healthleap" }), state: { values: vals } } });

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
    b.insert = ((r: object) => insert({ status: "offered", version: 0, client: null, slack_ts: null, ats_note_id: null, ats_error: null, status_changed_at: new Date().toISOString(), ...r })) as never;
    return b;
  }) as never;
  slackPost = (b) => ({ ok: true, channel: b.channel === "UREC" ? "DREC" : b.channel, ts: `ts-${calls.length}` });
  ashby = [{ id: "11111111-1111-4111-8111-111111111111", name: "Jane Doe", primaryEmailAddress: { value: "jane@example.org" }, profileUrl: "https://app.ashbyhq.com/c/1", source: { title: "Referral" }, socialLinks: [{ url: "https://linkedin.com/in/jane" }] }];
  parse.mockReset();
  parse.mockResolvedValue({ stop_reason: "end_turn", parsed_output: { background: ["Backend engineer"], strongest_signal: ["Rebuilt billing [4:04]", "Made up [9:09]"], concerns: ["Short tenure"], target_comp: ["$200K"], work_auth: [], why: [], suggestion_reason: "Real depth." } });
});

describe("post-call scorecards", () => {
  it("goes from Fathom's ping to a post in the client's channel and a note in Ashby", async () => {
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
    expect(to("chat.postMessage")).toHaveLength(1); // nothing has reached the client yet

    ENV.SCORECARD_SLACK_USER_TOKEN = "xoxp-me";
    await click("post");
    const post = to("chat.postMessage")[1];
    expect(post.body.channel).toBe("C0C52TTNLJC");
    expect(post.auth).toBe("Bearer xoxp-me");
    expect(post.body.text).toContain("(<https://fathom.video/share/abc?timestamp=244|4:04>)");
    expect(post.body.text).toContain("Send to <@U0BG0URP4H0> for system design. Real depth.");
    expect(to("createNote")).toHaveLength(1);
    expect(row()).toMatchObject({ status: "posted", ats_note_id: "note-1", ats_error: null });

    await click("post");
    expect(to("chat.postMessage")).toHaveLength(2);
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
    expect(to("chat.postMessage")).toHaveLength(1);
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
    Object.assign(row(), { status: "draft", body: "x", status_changed_at: "2026-12-18T16:00:00Z" });
    expect(await sweepScorecards(now)).toMatchObject({ reminded: 1 });
    expect(await sweepScorecards(now)).toMatchObject({ reminded: 0 });
    expect(reminderHours(new Date("2026-12-19T20:00:00Z"))).toBe(false);
    expect(reminderHours(new Date("2026-12-18T12:30:00Z"))).toBe(false);
  });
});
