import { describe, expect, it } from "vitest";
import { instantlyLeadBody, instantlyStepConfig, instantlyStepIssues, readInstantlyResponse } from "@/lib/handoffs/shared";
import { validateCampaign, validateSequence } from "@/lib/campaigns/sequence";
import { DEFAULT_TRIGGERS } from "@/lib/campaigns/triggers";

const IC = "5cb191ff-0875-4a3f-95e8-464e9a19c6fc";
const AF = "5c9098ed-d7df-402f-85e0-f7a635c35c86";

describe("Add to Instantly step settings", () => {
  it("reads the campaign id and key variable, defaulting the key name", () => {
    expect(instantlyStepConfig({ body: ` ${IC} `, subject: "INSTANTLY_HEALTHLEAP_API_KEY" })).toEqual({ targetCampaignId: IC, keyEnv: "INSTANTLY_HEALTHLEAP_API_KEY" });
    expect(instantlyStepConfig({ body: IC, subject: null }).keyEnv).toBe("INSTANTLY_API_KEY");
  });
  it("only accepts INSTANTLY*_API_KEY variables", () => {
    expect(instantlyStepIssues({ body: IC, subject: "INSTANTLY_HEALTHLEAP_API_KEY" })).toEqual([]);
    expect(instantlyStepIssues({ body: IC, subject: "INSTANTLY_API_KEY" })).toEqual([]);
    expect(instantlyStepIssues({ body: IC, subject: "PROCENSE_AIMFOX_API_KEY" })).toHaveLength(1);
    expect(instantlyStepIssues({ body: IC, subject: "FOXAIM_SUPABASE_SERVICE_ROLE_KEY" })).toHaveLength(1);
  });
  it("requires an Instantly campaign id (a UUID)", () => {
    expect(instantlyStepIssues({ body: "", subject: null })[0]).toMatch(/Enter the Instantly campaign ID/);
    expect(instantlyStepIssues({ body: "https://app.instantly.ai/app/campaign/x", subject: null })[0]).toMatch(/looks wrong/);
  });
});

describe("Instantly lead body", () => {
  const p = { email: "jane@acme.com", first_name: "Jane", last_name: "Doe", company: "Acme", job_title: "Staff Engineer", linkedin_url: "https://www.linkedin.com/in/jane" };

  it("maps the lead, its custom fields and the LinkedIn URL", () => {
    expect(instantlyLeadBody(IC, p, { "Personalization Line": "Loved your talk on Kafka.", empty: "  " })).toEqual({
      campaign: IC,
      email: "jane@acme.com",
      first_name: "Jane",
      last_name: "Doe",
      company_name: "Acme",
      job_title: "Staff Engineer",
      personalization: "Loved your talk on Kafka.",
      custom_variables: { personalization_line: "Loved your talk on Kafka.", linkedin_url: "https://www.linkedin.com/in/jane" },
      skip_if_in_workspace: true,
      skip_if_in_campaign: true,
    });
  });
  it("leaves out names it doesn't have", () => {
    const b = instantlyLeadBody(IC, { ...p, first_name: null, last_name: null, company: null, job_title: null });
    expect(b).not.toHaveProperty("first_name");
    expect(b).not.toHaveProperty("company_name");
    expect(b).not.toHaveProperty("personalization");
    expect(b.custom_variables).toEqual({ linkedin_url: p.linkedin_url });
  });
});

describe("Instantly responses", () => {
  it("reads success, duplicates and errors", () => {
    expect(readInstantlyResponse(200, { id: "lead-1" })).toEqual({ ok: true, note: "Added to the Instantly campaign" });
    expect(readInstantlyResponse(200, {})).toEqual({ ok: true, note: "Already in Instantly, not added again" });
    expect(readInstantlyResponse(401, {})).toEqual({ ok: false, error: "Instantly rejected the API key" });
    expect(readInstantlyResponse(404, {})).toEqual({ ok: false, error: "Instantly campaign not found" });
    expect(readInstantlyResponse(400, { message: "Invalid email address" })).toEqual({ ok: false, error: "Instantly error 400: Invalid email address" });
  });
  it("marks rate limits and outages as transient", () => {
    expect(readInstantlyResponse(429, {})).toMatchObject({ ok: false, transient: true });
    expect(readInstantlyResponse(503, {})).toMatchObject({ ok: false, transient: true });
  });
});

describe("validation", () => {
  it("accepts an Instantly step on the not-accepted track and warns elsewhere", () => {
    const ok = validateSequence([{ action: "instantly", delay_minutes: 0, body: IC, subject: "INSTANTLY_HEALTHLEAP_API_KEY", track: "not_accepted" }], { track: "not_accepted" });
    expect(ok).toEqual([]);
    const main = validateSequence([{ action: "instantly", delay_minutes: 0, body: IC, subject: null, track: "main" }], { track: "main" });
    expect(main.filter((i) => i.level === "error")).toEqual([]);
    expect(main.some((i) => i.level === "warning" && /If not accepted/.test(i.message))).toBe(true);
    const bad = validateSequence([{ action: "instantly", delay_minutes: 0, body: "nope", subject: "OPENAI_API_KEY", track: "not_accepted" }], { track: "not_accepted" });
    expect(bad.filter((i) => i.level === "error")).toHaveLength(2);
  });

  it("validates the recruiting flow: invite, accept goes to review, no accept in 3 days goes to Instantly", () => {
    const issues = validateCampaign(
      [
        { action: "connection_request", delay_minutes: 0, body: "", track: "main" },
        { action: "handoff", delay_minutes: 30, body: AF, subject: "HEALTHLEAP_AIMFOX_API_KEY", track: "accepted" },
        { action: "instantly", delay_minutes: 0, body: IC, subject: "INSTANTLY_HEALTHLEAP_API_KEY", track: "not_accepted" },
      ],
      { ...DEFAULT_TRIGGERS, on_accept: "branch", on_not_accepted: "branch", invite_timeout_days: 3, withdraw_on_timeout: true },
    );
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });
});
