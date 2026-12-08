/**
 * "Add to Instantly" campaign step (pure, shared by the builder UI, server
 * actions and the engine).
 *
 * The step contacts no one on LinkedIn. When a prospect reaches it (typically
 * "If not accepted"), the lead is added to an Instantly campaign, which sends
 * the emails. Several campaign ids split leads evenly between them (an A/B
 * test): each prospect always lands on the same one.
 *
 * The step stores the Instantly campaign id(s) in `body` (one per line, or
 * comma separated) and, in `subject`, the NAME of the environment variable
 * holding the Instantly API key (never the key). Only INSTANTLY*_API_KEY names
 * are accepted, so a step can never point at another secret.
 *
 * A prospect without an email address waits on the step (paused, with
 * WAITING_FOR_EMAIL) until one is added; then it resumes on its own.
 */
import { INSTANTLY_KEY_ENV_RE } from "./key-env";

export const DEFAULT_INSTANTLY_KEY_ENV = "INSTANTLY_API_KEY";
export const INSTANTLY_CAMPAIGN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_INSTANTLY_VARIANTS = 4;
/** last_error of an enrollment parked on an Instantly step until the prospect has an email address. */
export const WAITING_FOR_EMAIL = "Waiting for an email address";

export function instantlyStepConfig(step: { body: string; subject?: string | null }) {
  const campaignIds = [...new Set(step.body.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
  return { campaignIds, keyEnv: (step.subject ?? "").trim() || DEFAULT_INSTANTLY_KEY_ENV };
}

/** Problems with an Instantly step's settings, for the builder and server-side validation. */
export function instantlyStepIssues(step: { body: string; subject?: string | null }): string[] {
  const { campaignIds, keyEnv } = instantlyStepConfig(step);
  const out: string[] = [];
  if (!campaignIds.length) out.push("Enter the Instantly campaign ID to add leads to.");
  else if (campaignIds.some((id) => !INSTANTLY_CAMPAIGN_ID_RE.test(id))) out.push("An Instantly campaign ID looks wrong (copy it from the campaign's URL in Instantly).");
  if (campaignIds.length > MAX_INSTANTLY_VARIANTS) out.push(`At most ${MAX_INSTANTLY_VARIANTS} Instantly campaigns per step.`);
  if (!INSTANTLY_KEY_ENV_RE.test(keyEnv)) out.push("The API key variable must be an environment variable name like INSTANTLY_API_KEY.");
  return out;
}

/** Stable split: the same prospect always gets the same campaign (FNV-1a over its id). */
export function pickVariant<T>(variants: readonly T[], key: string): T {
  if (variants.length <= 1) return variants[0];
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return variants[h % variants.length];
}

export type InstantlyLeadInput = {
  email: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  job_title: string | null;
  linkedin_url: string;
  custom: Record<string, string>;
};

/**
 * Request body for Instantly "Create lead" (POST /leads) into a campaign.
 * A custom field named "personalization" fills Instantly's {{personalization}}.
 */
export function instantlyLeadBody(campaignId: string, p: InstantlyLeadInput) {
  const { personalization, ...rest } = p.custom;
  const custom: Record<string, string> = { linkedin_url: p.linkedin_url };
  if (p.job_title) custom.job_title = p.job_title;
  for (const [k, v] of Object.entries(rest)) if (v != null && String(v).trim()) custom[k] = String(v);
  return {
    campaign: campaignId,
    email: p.email,
    ...(p.first_name ? { first_name: p.first_name } : {}),
    ...(p.last_name ? { last_name: p.last_name } : {}),
    ...(p.company ? { company_name: p.company } : {}),
    personalization: personalization?.trim() ?? "",
    skip_if_in_campaign: true,
    custom_variables: custom,
  };
}

export type InstantlyPushOutcome = { ok: true; leadId: string | null } | { ok: false; retry: boolean; error: string };

/** Reads Instantly's answer to POST /leads. 429 / 5xx / network errors are retried later; other errors are final. */
export function readInstantlyLeadResponse(status: number, json: unknown, bodyText = ""): InstantlyPushOutcome {
  const j = (json ?? {}) as { id?: unknown; message?: unknown; error?: unknown };
  if (status >= 200 && status < 300) return { ok: true, leadId: typeof j.id === "string" ? j.id : null };
  const detail = typeof j.message === "string" ? j.message : typeof j.error === "string" ? j.error : bodyText.slice(0, 200);
  if (status === 0 || status === 429 || status >= 500) return { ok: false, retry: true, error: `Instantly ${status || "unreachable"}${detail ? `: ${detail}` : ""}` };
  if (status === 401 || status === 403) return { ok: false, retry: false, error: "Instantly rejected the API key" };
  if (status === 404) return { ok: false, retry: false, error: "Instantly campaign not found" };
  return { ok: false, retry: false, error: `Instantly error ${status}${detail ? `: ${detail}` : ""}` };
}
