import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import { instantlyLeadBody, instantlyStepConfig, instantlyStepIssues, pickVariant, readInstantlyLeadResponse, WAITING_FOR_EMAIL } from "@/lib/instantly/step";
import { validateCampaign } from "@/lib/campaigns/sequence";
import { DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";

const A = "92e76c4d-b338-4a6d-a7c9-0fcd6e9b4640";
const B = "9f568ffb-62c8-4979-b718-f06b40064ff1";

describe("Instantly step settings", () => {
  it("reads campaign ids (A/B) and the key variable", () => {
    expect(instantlyStepConfig({ body: `${A}\n${B}, ${A}`, subject: "" })).toEqual({ campaignIds: [A, B], keyEnv: "INSTANTLY_API_KEY" });
    expect(instantlyStepConfig({ body: A, subject: "INSTANTLY_HEALTHLEAP_API_KEY" }).keyEnv).toBe("INSTANTLY_HEALTHLEAP_API_KEY");
  });

  it("flags missing or malformed settings, and never another secret", () => {
    expect(instantlyStepIssues({ body: "", subject: null })).toEqual(["Enter the Instantly campaign ID to add leads to."]);
    expect(instantlyStepIssues({ body: "not-an-id", subject: null })[0]).toMatch(/looks wrong/);
    expect(instantlyStepIssues({ body: A, subject: "SUPABASE_SERVICE_ROLE_KEY" })[0]).toMatch(/INSTANTLY_API_KEY/);
    expect(instantlyStepIssues({ body: `${A}\n${B}`, subject: "INSTANTLY_API_KEY" })).toEqual([]);
  });

  it("is valid in “If not accepted”, with a hint elsewhere", () => {
    const invite = { action: "connection_request" as const, delay_minutes: 0, body: "", track: "main" as const };
    const step = { action: "instantly" as const, delay_minutes: 0, body: `${A}\n${B}`, subject: "INSTANTLY_API_KEY", track: "not_accepted" as const };
    const ok = validateCampaign([invite, step], { ...DEFAULT_TRIGGERS, on_not_accepted: "branch", invite_timeout_days: 3 });
    expect(ok.filter((i) => i.level === "error")).toEqual([]);
    const onMain = validateCampaign([invite, { ...step, track: "main" }], DEFAULT_TRIGGERS);
    expect(onMain.some((i) => i.level === "warning" && /If not accepted/.test(i.message))).toBe(true);
  });

  it("splits leads evenly and keeps each lead on one variant", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const toA = ids.filter((id) => pickVariant([A, B], id) === A).length;
    expect(toA).toBeGreaterThan(900);
    expect(toA).toBeLessThan(1100);
    expect(pickVariant([A, B], ids[7])).toBe(pickVariant([A, B], ids[7]));
    expect(pickVariant([A], ids[7])).toBe(A);
  });

  it("builds the lead with personalization and custom variables", () => {
    const body = instantlyLeadBody(A, {
      email: "jane@example.com", first_name: "Jane", last_name: null, company: "Acme", job_title: "Engineer",
      linkedin_url: "https://www.linkedin.com/in/jane", custom: { personalization: " Loved your talk. ", stack: "TypeScript", empty: " " },
    });
    expect(body).toEqual({
      campaign: A, email: "jane@example.com", first_name: "Jane", company_name: "Acme", personalization: "Loved your talk.", skip_if_in_campaign: true,
      custom_variables: { linkedin_url: "https://www.linkedin.com/in/jane", job_title: "Engineer", stack: "TypeScript" },
    });
  });

  it("retries rate limits and outages, but not bad settings", () => {
    expect(readInstantlyLeadResponse(200, { id: "lead1" })).toEqual({ ok: true, leadId: "lead1" });
    expect(readInstantlyLeadResponse(429, null)).toMatchObject({ ok: false, retry: true });
    expect(readInstantlyLeadResponse(503, null)).toMatchObject({ ok: false, retry: true });
    expect(readInstantlyLeadResponse(0, null, "fetch failed")).toMatchObject({ ok: false, retry: true });
    expect(readInstantlyLeadResponse(401, null)).toEqual({ ok: false, retry: false, error: "Instantly rejected the API key" });
    expect(readInstantlyLeadResponse(404, null)).toMatchObject({ ok: false, retry: false });
  });
});

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

let db: FakeDb;
const calls: { path: string; body: unknown }[] = [];
let answer: () => unknown = () => ({ id: "lead1" });
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/audit", () => ({ recordActivity: async () => {}, notifyWorkspace: async () => {}, audit: async () => {} }));
let wilbur: FakeDb | "broken" | null = null;
vi.mock("@/lib/companies/sync", () => ({
  wilburClient: () => {
    if (wilbur === "broken") return { from: () => ({ select: () => ({ in: () => ({ not: async () => ({ data: null, error: { message: "down" } }) }) }) }) };
    if (!wilbur) throw new Error("Wilbur not configured");
    return wilbur.client;
  },
}));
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
    instantlyCall: async (_key: string, _method: string, path: string, body: unknown) => {
      calls.push({ path, body });
      const a = answer();
      if (a instanceof Error) throw a;
      return a;
    },
  };
});
const { pushToInstantly, resumeWaitingForEmail, INSTANTLY_MAX_ATTEMPTS } = await import("@/lib/instantly/enroll");
const { InstantlyError } = await import("@/lib/instantly/client");

describe("pushToInstantly", () => {
  const campaign = { id: "c1", workspace_id: "w1", name: "Procense SWE" };
  const step = { id: "n0", campaign_id: "c1", track: "not_accepted", position: 2, action: "instantly", delay_minutes: 0, body: `${A}\n${B}`, subject: "INSTANTLY_API_KEY" };
  const steps = [{ id: "s0", campaign_id: "c1", track: "main", position: 0, action: "connection_request", delay_minutes: 0, body: "" }, step];
  const cp = () => db.tables.campaign_prospects[0] as never;

  beforeEach(() => {
    calls.length = 0;
    answer = () => ({ id: "lead1" });
    wilbur = null;
    db = createFakeDb({
      prospects: [{ id: "p1", workspace_id: "w1", first_name: "Jane", last_name: "Doe", company: "Acme", job_title: "SWE", linkedin_url: "https://www.linkedin.com/in/jane", email: null, deleted_at: null, do_not_contact: false }],
      campaign_prospects: [{ id: "cp1", workspace_id: "w1", campaign_id: "c1", prospect_id: "p1", track: "not_accepted", current_step: 0, status: "in_progress", replied_at: null, assigned_account_id: "acc1" }],
      prospect_custom_fields: [],
      instantly_pushes: [],
    });
  });

  it("waits for an email, then resumes and adds the lead when one is set", async () => {
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("waiting_email");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "paused", last_error: WAITING_FOR_EMAIL, next_action_at: null });
    expect(calls).toEqual([]);

    db.tables.prospects[0].email = "Jane@Example.com ";
    expect(await resumeWaitingForEmail("w1", ["p1"])).toBe(1);
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", last_error: null });

    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/leads");
    expect(calls[0].body).toMatchObject({ email: "jane@example.com", first_name: "Jane", company_name: "Acme" });
    expect([A, B]).toContain((calls[0].body as { campaign: string }).campaign);
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "sent", attempts: 1, instantly_lead_id: "lead1", key_env: "INSTANTLY_API_KEY" });
    // last step on the track: done
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "completed", current_step: 1 });
  });

  it("never adds someone who replied or is do-not-contact", async () => {
    db.tables.prospects[0].email = "jane@example.com";
    db.tables.campaign_prospects[0].replied_at = "2026-12-01T00:00:00.000Z";
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("skipped");
    db.tables.campaign_prospects[0] = { ...db.tables.campaign_prospects[0], replied_at: null, current_step: 0, status: "in_progress" };
    db.tables.prospects[0].do_not_contact = true;
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("skips someone who replied to us elsewhere since they were enrolled", async () => {
    db.tables.prospects[0].email = "jane@example.com";
    wilbur = createFakeDb({
      unibox_conversations: [{ lead_linkedin_url: "https://www.linkedin.com/in/jane/", lead_email: null, campaign_name: "Nirat SDR connect", replied_at: "2026-12-10T00:00:00.000Z" }],
    });
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("skipped");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "skipped", next_action_at: null });
    expect(db.tables.campaign_prospects[0].last_error).toMatch(/Already replied to us in Wilbur \(Nirat SDR connect\)/);
    expect(calls).toEqual([]);
  });

  it("matches an earlier email reply on the address, and a reply in another campaign", async () => {
    db.tables.prospects[0].email = "Jane@Example.com";
    wilbur = createFakeDb({ unibox_conversations: [{ lead_linkedin_url: null, lead_email: "jane@example.com", campaign_name: "Instantly", replied_at: "2026-12-10T00:00:00.000Z" }] });
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("skipped");

    db.tables.campaign_prospects[0] = { ...db.tables.campaign_prospects[0], status: "in_progress", last_error: null };
    wilbur = createFakeDb({ unibox_conversations: [] });
    db.tables.prospects[0].linkedin_url_normalized = "https://www.linkedin.com/in/jane";
    db.tables.prospects.push({ id: "p2", workspace_id: "w2", linkedin_url_normalized: "https://www.linkedin.com/in/jane", deleted_at: null });
    db.tables.campaign_prospects.push({ id: "cp2", workspace_id: "w2", campaign_id: "c-nirat", prospect_id: "p2", replied_at: "2026-12-11T00:00:00.000Z" });
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("skipped");
    expect(db.tables.campaign_prospects[0].last_error).toMatch(/another Recruitcha campaign/);
    expect(calls).toEqual([]);
  });

  it("retries later when Wilbur can't be read, rather than emailing blind", async () => {
    db.tables.prospects[0].email = "jane@example.com";
    wilbur = "broken";
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("retry");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", current_step: 0 });
    expect(db.tables.campaign_prospects[0].next_action_at).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("retries a rate limit later, and gives up on a bad key", async () => {
    db.tables.prospects[0].email = "jane@example.com";
    answer = () => new InstantlyError("Instantly 429: slow down", 429);
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("retry");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "in_progress", current_step: 0 });
    expect(db.tables.campaign_prospects[0].next_action_at).toBeTruthy();
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "pending", attempts: 1 });

    answer = () => new InstantlyError("Instantly 401: no", 401);
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("failed");
    expect(db.tables.campaign_prospects[0]).toMatchObject({ status: "failed", last_error: "Instantly rejected the API key" });
    expect(db.tables.instantly_pushes[0]).toMatchObject({ status: "failed", attempts: 2 });
  });

  it("stops retrying after the attempt limit, and keeps a lead on its first variant", async () => {
    db.tables.prospects[0].email = "jane@example.com";
    answer = () => new InstantlyError("Instantly 503", 503);
    for (let i = 0; i < INSTANTLY_MAX_ATTEMPTS - 1; i++) expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("retry");
    expect(new Set(calls.map((c) => (c.body as { campaign: string }).campaign)).size).toBe(1);
    expect(await pushToInstantly(campaign as never, steps as never, step as never, cp())).toBe("failed");
  });
});
