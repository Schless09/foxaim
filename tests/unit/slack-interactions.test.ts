import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const SECRET = "test-signing-secret";
const responses: { url: string; body: Record<string, unknown> }[] = [];
const decideHandoff = vi.fn(async () => ({ ok: true as const, status: "sent" as const, note: "Added to the Aimfox campaign" }));
let slackEmail: string | null = "andy@example.com";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}), recordActivity: async () => {}, notifyWorkspace: async () => {} }));
vi.mock("@/lib/env", () => ({ env: () => ({ SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: "xoxb-test" }), appUrl: (p: string) => p }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void (pending = Promise.resolve(fn())) }));
vi.mock("@/lib/slack", () => ({
  slackUserEmail: async () => ({ email: slackEmail, error: slackEmail ? undefined : "no_email" }),
  respondToSlack: async (url: string, body: Record<string, unknown>) => void responses.push({ url, body }),
}));
vi.mock("@/lib/handoffs", () => ({ decideHandoff }));
let pending: Promise<unknown> = Promise.resolve();
const { POST } = await import("@/app/api/webhooks/slack/route");

const H = "5c9098ed-d7df-402f-85e0-f7a635c35c86";
function request(actionId: string, opts: { badSig?: boolean } = {}) {
  const payload = { type: "block_actions", user: { id: "U1" }, response_url: "https://hooks.slack.com/actions/x", actions: [{ action_id: actionId, value: H }], message: { text: "Jane accepted", blocks: [{ type: "section" }, { type: "actions" }] } };
  const body = "payload=" + encodeURIComponent(JSON.stringify(payload));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", opts.badSig ? "wrong" : SECRET).update(`v0:${ts}:${body}`).digest("hex");
  return new Request("https://app/api/webhooks/slack", { method: "POST", body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": sig } });
}

beforeEach(() => {
  responses.length = 0;
  decideHandoff.mockClear();
  slackEmail = "andy@example.com";
  db = createFakeDb({
    handoffs: [{ id: H, workspace_id: "w1" }],
    profiles: [{ id: "u1", email: "andy@example.com", full_name: "Andy" }],
    workspace_members: [{ workspace_id: "w1", user_id: "u1", role: "owner" }],
  });
});

describe("Slack hand-off buttons", () => {
  it("rejects requests Slack didn't sign", async () => {
    expect((await POST(request("handoff_approve", { badSig: true }))).status).toBe(401);
    expect(decideHandoff).not.toHaveBeenCalled();
  });

  it("approves as the matching workspace member and replaces the buttons", async () => {
    expect((await POST(request("handoff_approve"))).status).toBe(200);
    await pending;
    expect(decideHandoff).toHaveBeenCalledWith(H, "w1", "u1", "approve");
    expect(responses[0].body).toMatchObject({ replace_original: true });
    expect(JSON.stringify(responses[0].body.blocks)).toContain("Handed off to Aimfox by *Andy*");
    expect(JSON.stringify(responses[0].body.blocks)).not.toContain('"actions"');
  });

  it("refuses people who aren't workspace members", async () => {
    slackEmail = "stranger@example.com";
    await POST(request("handoff_approve"));
    await pending;
    expect(decideHandoff).not.toHaveBeenCalled();
    expect(responses[0].body).toMatchObject({ response_type: "ephemeral", replace_original: false });
  });

  it("ignores link buttons", async () => {
    expect((await POST(request("handoff_review"))).status).toBe(200);
    await pending;
    expect(decideHandoff).not.toHaveBeenCalled();
  });
});
