import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { decideAccept, DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";

let db: FakeDb;
const calls: { method: string; path: string; body: unknown }[] = [];
let respond: (method: string, path: string) => unknown = () => ({});
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
vi.mock("@/lib/instantly/client", async () => {
  const { INSTANTLY_KEY_ENV_RE } = await import("@/lib/instantly/key-env");
  class InstantlyError extends Error {
    constructor(message: string, readonly status: number) {
      super(message);
    }
  }
  return {
    INSTANTLY_KEY_ENV_RE,
    InstantlyError,
    instantlyCall: async (_key: string, method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      const r = respond(method, path);
      if (r instanceof Error) throw r;
      return r;
    },
  };
});
const { requestInstantlyRemoval, processInstantlyRemovals, MAX_REMOVE_ATTEMPTS } = await import("@/lib/instantly/cross-stop");
const { onInstantlyReply } = await import("@/lib/instantly/reply-stop");
const { applyAccept, applyReply } = await import("@/lib/campaigns/transitions");
const { InstantlyError } = await import("@/lib/instantly/client");

const CAMPAIGN_A = "92e76c4d-b338-4a6d-a7c9-0fcd6e9b4640";
const AT = "2026-12-09T10:00:00.000Z";

const push = (over: Record<string, unknown> = {}) => ({
  id: "push1", workspace_id: "w1", campaign_id: "c1", campaign_prospect_id: "cp1", step_id: "n0", prospect_id: "p1",
  instantly_campaign_id: CAMPAIGN_A, key_env: "INSTANTLY_API_KEY", email: "jane@example.com", status: "sent",
  instantly_lead_id: "lead1", remove_reason: null, remove_attempts: 0, updated_at: "2026-12-08T00:00:00.000Z", ...over,
});

beforeEach(() => {
  calls.length = 0;
  respond = () => ({});
  db = createFakeDb({
    campaigns: [{ id: "c1", workspace_id: "w1", name: "SWE", status: "active", ...DEFAULT_TRIGGERS, on_accept: "branch", on_not_accepted: "branch", invite_timeout_days: 3 }],
    campaign_steps: [
      { id: "s0", campaign_id: "c1", track: "main", position: 0, action: "connection_request", delay_minutes: 0 },
      { id: "a0", campaign_id: "c1", track: "accepted", position: 1, action: "handoff", delay_minutes: 30 },
      { id: "n0", campaign_id: "c1", track: "not_accepted", position: 2, action: "instantly", delay_minutes: 0 },
    ],
    campaign_prospects: [{ id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", status: "completed", track: "not_accepted", current_step: 1, replied_at: null, connection_status: "pending", next_action_at: null }],
    instantly_pushes: [push()],
    sending_jobs: [],
    handoffs: [],
  });
});

describe("LinkedIn → Instantly", () => {
  it("a late acceptance marks the Instantly lead for removal and still starts the accept steps", async () => {
    expect(await applyAccept("cp1", AT)).toBe("branched");
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "remove_pending", remove_reason: "accepted_on_linkedin" });
    expect(db.tables.campaign_prospects[0]).toMatchObject({ track: "accepted" });
  });

  it("a LinkedIn reply marks it for removal; an auto-reply doesn't", async () => {
    db.tables.campaign_prospects[0].status = "in_progress";
    await applyReply("cp1", "linkedin", AT, { intent: "out_of_office", follow_up_on: null } as never);
    expect(db.tables.instantly_pushes[0].status).toBe("sent");
    await applyReply("cp1", "linkedin", AT);
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "remove_pending", remove_reason: "replied_on_linkedin" });
  });

  it("only touches live pushes of that prospect in that workspace", async () => {
    db.tables.instantly_pushes.push(push({ id: "push2", prospect_id: "p2" }), push({ id: "push3", workspace_id: "w2" }), push({ id: "push4", status: "replied" }));
    expect(await requestInstantlyRemoval("w1", "p1", "messaged_on_linkedin")).toBe(1);
    expect(db.tables.instantly_pushes.map((p) => p.status)).toEqual(["remove_pending", "sent", "sent", "replied"]);
  });

  it("deletes the lead in Instantly, looking it up by email when the id wasn't stored", async () => {
    db.tables.instantly_pushes[0] = push({ status: "remove_pending", instantly_lead_id: null });
    respond = (method, path) => (path === "/leads/list" ? { items: [{ id: "lead9", email: "jane@example.com", campaign: CAMPAIGN_A }] } : {});
    expect(await processInstantlyRemovals()).toEqual({ removed: 1, failed: 0 });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /leads/list", "DELETE /leads/lead9"]);
    expect(calls[0].body).toEqual({ campaign: CAMPAIGN_A, contacts: ["jane@example.com"], limit: 10 });
    expect(db.tables.instantly_pushes[0].status).toBe("removed");
  });

  it("treats an already deleted lead as removed, and retries other errors up to a limit", async () => {
    db.tables.instantly_pushes[0] = push({ status: "remove_pending" });
    respond = () => new InstantlyError("Instantly 404", 404);
    expect(await processInstantlyRemovals()).toEqual({ removed: 1, failed: 0 });

    db.tables.instantly_pushes[0] = push({ status: "remove_pending", remove_attempts: MAX_REMOVE_ATTEMPTS - 2 });
    respond = () => new InstantlyError("Instantly 503", 503);
    await processInstantlyRemovals();
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "remove_pending", remove_attempts: MAX_REMOVE_ATTEMPTS - 1 });
    await processInstantlyRemovals();
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "remove_failed", remove_attempts: MAX_REMOVE_ATTEMPTS });
  });
});

describe("Instantly → LinkedIn", () => {
  it("an email reply stops LinkedIn: reply recorded, no accept steps later, pending hand-off dismissed", async () => {
    db.tables.handoffs.push({ id: "h1", workspace_id: "w1", prospect_id: "p1", status: "pending" });
    expect(await onInstantlyReply({ campaignId: CAMPAIGN_A, leadEmail: "Jane@Example.com", at: AT })).toBe(1);
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "replied", replied_at: AT });
    expect(db.tables.campaign_prospects[0]).toMatchObject({ replied_at: AT, replied_via: "email" });
    expect(db.tables.handoffs[0].status).toBe("dismissed");

    // they accept afterwards: no hand-off steps, and nothing left to remove in Instantly
    expect(await applyAccept("cp1", AT)).toBe("none");
    expect(db.tables.campaign_prospects[0].track).toBe("not_accepted");
    expect(db.tables.instantly_pushes[0].status).toBe("replied");
  });

  it("stops an enrollment still waiting on LinkedIn", async () => {
    Object.assign(db.tables.campaign_prospects[0], { status: "waiting_connection", track: "main", current_step: 0 });
    await onInstantlyReply({ campaignId: CAMPAIGN_A, leadEmail: "jane@example.com", at: AT });
    expect(db.tables.campaign_prospects[0].status).toBe("replied");
  });

  it("ignores auto-replies, other campaigns and repeats", async () => {
    expect(await onInstantlyReply({ campaignId: CAMPAIGN_A, leadEmail: "jane@example.com", at: AT, isAutoReply: true })).toBe(0);
    expect(await onInstantlyReply({ campaignId: "other", leadEmail: "jane@example.com", at: AT })).toBe(0);
    expect(await onInstantlyReply({ campaignId: CAMPAIGN_A, leadEmail: "jane@example.com", at: AT })).toBe(1);
    expect(await onInstantlyReply({ campaignId: CAMPAIGN_A, leadEmail: "jane@example.com", at: AT })).toBe(0);
  });
});

describe("decideAccept", () => {
  it("doesn't start the accept steps for someone who already replied", () => {
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "completed", acceptedSteps: 1, replied: true })).toBe("none");
    expect(decideAccept({ rule: "branch", track: "not_accepted", status: "completed", acceptedSteps: 1 })).toBe("branch");
  });
});
