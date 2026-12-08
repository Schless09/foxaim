import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import type { Campaign, CampaignProspect, CampaignStep } from "@/lib/db/types";

let db: FakeDb;
const calls: { path: string; body: unknown }[] = [];
let answer: () => unknown = () => ({ id: "lead-1" });

class InstantlyError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/slack", () => ({ postToUniboxChannelDetailed: async () => ({ ok: true }), slackConfigured: () => false, slackInteractive: () => false, updateSlackMessage: async () => {} }));
vi.mock("@/lib/env", () => ({ env: () => ({}), appUrl: (p: string) => p }));
vi.mock("@/lib/instantly/client", () => ({
  InstantlyError,
  instantlyCall: async (_k: string, _m: string, path: string, body: unknown) => {
    calls.push({ path, body });
    return answer();
  },
}));
const { pushToInstantly, sendHandoff } = await import("@/lib/handoffs");

const IC = "5cb191ff-0875-4a3f-95e8-464e9a19c6fc";
const c = { id: "c1", workspace_id: "w1", name: "SWE" } as Campaign;
const step = { id: "s-ins", action: "instantly", body: IC, subject: "INSTANTLY_HEALTHLEAP_API_KEY", track: "not_accepted", delay_minutes: 0, position: 0 } as CampaignStep;
const steps = [step];
const cp = (over: Partial<CampaignProspect> = {}) =>
  ({ id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", assigned_account_id: "a1", track: "not_accepted", current_step: 0, status: "in_progress", replied_at: null, ...over }) as CampaignProspect;

function seed(email: string | null) {
  db = createFakeDb({
    prospects: [{ id: "p1", workspace_id: "w1", first_name: "Jane", last_name: "Doe", company: "Acme", job_title: "Engineer", linkedin_url: "https://www.linkedin.com/in/jane", email, do_not_contact: false, deleted_at: null }],
    prospect_custom_fields: [{ prospect_id: "p1", key: "personalization_line", value: "Saw your Kafka talk." }],
    campaign_prospects: [cp()],
    handoffs: [],
  });
}

beforeEach(() => {
  process.env.INSTANTLY_HEALTHLEAP_API_KEY = "test";
  calls.length = 0;
  answer = () => ({ id: "lead-1" });
});

describe("Add to Instantly step", () => {
  it("adds the lead to the Instantly campaign and completes the prospect", async () => {
    seed("Jane@Acme.com");
    expect(await pushToInstantly(c, steps, step, cp())).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/leads");
    expect(calls[0].body).toMatchObject({ campaign: IC, email: "jane@acme.com", first_name: "Jane", personalization: "Saw your Kafka talk.", skip_if_in_workspace: true });
    expect(db.tables.handoffs[0]).toMatchObject({ provider: "instantly", status: "sent", email: "jane@acme.com", key_env: "INSTANTLY_HEALTHLEAP_API_KEY", decided_by: null });
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "completed", current_step: 1 });
  });

  it("records a lead without an email as failed, without calling Instantly, and moves on", async () => {
    seed(null);
    expect(await pushToInstantly(c, steps, step, cp())).toBe("failed");
    expect(calls).toHaveLength(0);
    expect(db.tables.handoffs[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/No email address/) });
    expect(db.tables.campaign_prospects[0].status).toBe("completed");
  });

  it("Retry adds the lead once an email is added", async () => {
    seed(null);
    await pushToInstantly(c, steps, step, cp());
    db.tables.prospects[0].email = "jane@acme.com";
    const h = db.tables.handoffs[0];
    expect(await sendHandoff(h as never, "u1")).toMatchObject({ ok: true });
    expect(db.tables.handoffs[0]).toMatchObject({ status: "sent", decided_by: "u1", error: null });
  });

  it("leaves the prospect on the step after a rate limit, then adds them on the next try", async () => {
    seed("jane@acme.com");
    answer = () => {
      throw new InstantlyError("Instantly 429: {\"message\":\"slow down\"}", 429);
    };
    expect(await pushToInstantly(c, steps, step, cp())).toBe("retry");
    expect(db.tables.handoffs[0].status).toBe("pending");
    expect(db.tables.campaign_prospects[0].current_step).toBe(0);
    expect(Date.parse(db.tables.campaign_prospects[0].next_action_at as string)).toBeGreaterThan(Date.now());
    answer = () => ({ id: "lead-1" });
    expect(await pushToInstantly(c, steps, step, cp())).toBe("sent");
    expect(db.tables.handoffs).toHaveLength(1);
  });

  it("never emails someone who replied", async () => {
    seed("jane@acme.com");
    expect(await pushToInstantly(c, steps, step, cp({ replied_at: "2026-12-01T00:00:00Z" }))).toBe("skipped");
    expect(calls).toHaveLength(0);
    expect(db.tables.handoffs).toHaveLength(0);
  });

  it("fails clearly when the key variable isn't set", async () => {
    seed("jane@acme.com");
    delete process.env.INSTANTLY_HEALTHLEAP_API_KEY;
    expect(await pushToInstantly(c, steps, step, cp())).toBe("failed");
    expect(db.tables.handoffs[0].error).toBe("INSTANTLY_HEALTHLEAP_API_KEY is not set on this deployment");
  });

  it("reads Instantly's error message", async () => {
    seed("jane@acme.com");
    answer = () => {
      throw new InstantlyError("Instantly 400: {\"statusCode\":400,\"message\":\"Invalid email address\"}", 400);
    };
    expect(await pushToInstantly(c, steps, step, cp())).toBe("failed");
    expect(db.tables.handoffs[0].error).toBe("Instantly error 400: Invalid email address");
  });
});
