import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { alertRetryDelayMinutes } from "@/lib/inbox/slack-blocks";

let db: FakeDb;
const posts: { channel: string | null }[] = [];
let slackAnswer: { ok: boolean; error?: string; channel?: string; ts?: string } = { ok: false, error: "invalid_blocks" };

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/env", () => ({ env: () => ({}), appUrl: (p: string) => p }));
vi.mock("@/lib/slack", () => ({
  slackConfigured: () => true,
  slackInteractive: () => true,
  updateSlackMessage: async () => ({ ok: true }),
  postToChannelDetailed: async (channel: string | null) => (posts.push({ channel }), slackAnswer),
}));
vi.mock("@/lib/inbox/templates", () => ({ conversationContext: async () => ({ workspaceId: "w1", senderName: "Nirat", campaign: { name: "SWE" } }), quickReplies: async () => [] }));
vi.mock("@/lib/inbox/ai-draft", () => ({ aiBlockedReason: async () => null }));
const { postReplyAlert, retryReplyAlerts } = await import("@/lib/inbox/slack-alert");

const past = new Date(Date.now() - 60_000).toISOString();
const conv = (id: string, extra: Record<string, unknown> = {}) => ({
  id, workspace_id: "w1", channel: "linkedin", attendee_name: "Ichiro", status: "open", last_message_direction: "inbound", last_reply_intent: "interested",
  slack_ts: null, slack_alert_attempts: 0, slack_alert_next_at: null, ...extra,
});

beforeEach(() => {
  posts.length = 0;
  slackAnswer = { ok: false, error: "invalid_blocks" };
  db = createFakeDb({
    conversations: [conv("c1")],
    workspace_settings: [{ workspace_id: "w1", slack_channel: "niratbox" }],
    messages: [{ id: "m1", conversation_id: "c1", direction: "inbound", body: "Happy to connect", sent_at: past }],
    reply_classifications: [],
  });
});

const row = (id: string) => db.tables.conversations.find((c) => c.id === id)!;

describe("Slack reply alert retries", () => {
  it("backs off, then gives up", () => {
    expect([1, 2, 3, 4, 5, 6].map(alertRetryDelayMinutes)).toEqual([1, 5, 15, 60, 180, null]);
  });

  it("keeps a refused alert's error and schedules a retry", async () => {
    await postReplyAlert("c1");
    expect(posts).toEqual([{ channel: "niratbox" }]);
    expect(row("c1")).toMatchObject({ slack_alert_error: "invalid_blocks", slack_alert_attempts: 1, slack_ts: null });
    expect(Date.parse(row("c1").slack_alert_next_at as string)).toBeGreaterThan(Date.now());
  });

  it("posts a due alert again and clears the retry once Slack takes it", async () => {
    Object.assign(row("c1"), { slack_alert_attempts: 1, slack_alert_error: "invalid_blocks", slack_alert_next_at: past });
    slackAnswer = { ok: true, channel: "C1", ts: "123.4" };
    expect(await retryReplyAlerts()).toEqual({ posted: 1, failed: 0, dropped: 0 });
    expect(row("c1")).toMatchObject({ slack_channel: "C1", slack_ts: "123.4", slack_alert_error: null, slack_alert_attempts: 0, slack_alert_next_at: null });
  });

  it("drops a retry once the reply was answered or acknowledged, without posting", async () => {
    db.tables.conversations.push(conv("c2", { last_message_direction: "outbound", slack_alert_next_at: past }), conv("c3", { status: "archived", slack_alert_next_at: past }));
    expect(await retryReplyAlerts()).toEqual({ posted: 0, failed: 0, dropped: 2 });
    expect(posts).toEqual([]);
    expect(row("c2").slack_alert_next_at).toBeNull();
    expect(row("c3").slack_alert_next_at).toBeNull();
  });

  it("leaves alerts that aren't due yet alone", async () => {
    Object.assign(row("c1"), { slack_alert_next_at: new Date(Date.now() + 60_000).toISOString() });
    expect(await retryReplyAlerts()).toEqual({ posted: 0, failed: 0, dropped: 0 });
    expect(posts).toEqual([]);
  });
});
