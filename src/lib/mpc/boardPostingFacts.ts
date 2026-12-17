import { mpcJobPay, type MpcJobPay } from "@/lib/mpc/jobTerms";

/**
 * Pay and work model from a job board's public posting (Greenhouse, Ashby, Lever), for jobs
 * whose warehouse copy lost its description or never had these. The boards' own fields come
 * first; the posting text is a careful fallback that answers only when the wording is clear.
 * Pure.
 */

export type MpcWorkModel = "remote" | "hybrid" | "onsite";

/** Yearly / hourly pay ranges are sane only inside these yearly-equivalent bounds. */
const PER_YEAR = { year: 1, month: 12, week: 52, day: 260, hour: 2080 } as const;
function sane(pay: MpcJobPay | null): MpcJobPay | null {
  if (!pay || !pay.period) return null;
  const top = (pay.max ?? pay.min ?? 0) * PER_YEAR[pay.period];
  return top >= 15_000 && top <= 2_000_000 ? pay : null;
}

/** Greenhouse `pay_input_ranges` (with `pay_transparency=true`): cents, and a title like "Annual Salary:". */
export function mpcPayFromGreenhouse(ranges: unknown): MpcJobPay | null {
  if (!Array.isArray(ranges)) return null;
  for (const raw of ranges) {
    const range = (raw || {}) as Record<string, unknown>;
    const min = Number(range.min_cents) / 100;
    const max = Number(range.max_cents) / 100;
    const title = String(range.title || "");
    const period = /hour/i.test(title) ? "hour" : /month/i.test(title) ? "month" : "year";
    const pay = sane(mpcJobPay(min, max, range.currency_type || "USD", period));
    if (pay) return pay;
  }
  return null;
}

/** Ashby `compensation.summaryComponents` (with `includeCompensation=true`): the salary part. */
export function mpcPayFromAshby(compensation: unknown): MpcJobPay | null {
  const parts = ((compensation || {}) as Record<string, unknown>).summaryComponents;
  if (!Array.isArray(parts)) return null;
  for (const raw of parts) {
    const part = (raw || {}) as Record<string, unknown>;
    if (!/salary|hourly|wage/i.test(String(part.compensationType || ""))) continue;
    const interval = String(part.interval || "");
    const period = /hour/i.test(interval) ? "hour" : /month/i.test(interval) ? "month" : /week/i.test(interval) ? "week" : /year/i.test(interval) ? "year" : "";
    const pay = sane(mpcJobPay(part.minValue, part.maxValue, part.currencyCode || "USD", period));
    if (pay) return pay;
  }
  return null;
}

/** Lever `salaryRange`: `{ min, max, currency, interval: "per-year-salary" | "per-hour-wage" | … }`. */
export function mpcPayFromLever(range: unknown): MpcJobPay | null {
  if (!range || typeof range !== "object") return null;
  const r = range as Record<string, unknown>;
  return sane(mpcJobPay(r.min, r.max, r.currency || "USD", String(r.interval || "").replace(/-/g, " ")));
}

/** A board's own workplace field ("OnSite", "Hybrid", "Remote", "on-site"…). */
export function mpcWorkModelFromField(raw: unknown): MpcWorkModel | "" {
  const t = String(raw || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!t) return "";
  if (t.includes("hybrid")) return "hybrid";
  if (t.includes("remote")) return "remote";
  if (t.includes("onsite") || t.includes("inoffice") || t.includes("inperson") || t === "office") return "onsite";
  return "";
}

/** Greenhouse custom fields: a "Location Type" / "Workplace" / "Remote" field when the company has one. */
export function mpcWorkModelFromGreenhouseMetadata(metadata: unknown): MpcWorkModel | "" {
  if (!Array.isArray(metadata)) return "";
  for (const raw of metadata) {
    const field = (raw || {}) as Record<string, unknown>;
    if (!/location type|workplace|work type|work model|remote|on-?site|work arrangement/i.test(String(field.name || ""))) continue;
    const value = Array.isArray(field.value) ? field.value.join(" ") : field.value;
    const model = mpcWorkModelFromField(value);
    if (model) return model;
  }
  return "";
}

const TEXT_HYBRID = [
  /\bhybrid\b/i,
  // 1-4 office days; five is on-site.
  /\b(?:[1-4]|one|two|three|four)\s*(?:(?:-|to|or)\s*(?:[1-4]|two|three|four)\s*)?days?\s+(?:a|per|each)\s+week\b.{0,40}\b(?:office|on-?site|in[- ]person)\b/i,
];
const TEXT_REMOTE = [
  /\b(?:fully|100%|completely)\s+remote\b/i,
  /\bremote[- ](?:first|only)\b/i,
  /\b(?:this|the)\s+(?:role|position|job)\s+is\s+(?:a\s+)?(?:fully\s+)?remote\b/i,
  /\bwork\s+from\s+anywhere\b/i,
];
const TEXT_ONSITE = [
  /\b(?:this|the)\s+(?:role|position|job)\s+is\s+(?:based\s+)?(?:fully\s+)?(?:on-?site|in[- ]office|in[- ]person)\b/i,
  /\b(?:fully|100%)\s+(?:on-?site|in[- ]office|in[- ]person)\b/i,
  /\b(?:five|5)\s+days\s+(?:a|per)\s+week\s+(?:in|at)\s+(?:the\s+|our\s+)?office\b/i,
  /\b(?:on-?site|in[- ]office|in[- ]person)\s+(?:role|position)\b/i,
  /\bwork(?:ing)?\s+(?:on-?site|in[- ]office|in[- ]person)\b/i,
];

/**
 * Work model from the posting text, only when it's clear. "Remote work stipend" or "onsite gym"
 * never count; "hybrid or remote" is ambiguous and stays unknown. Hybrid wins over on-site
 * (hybrid roles describe their office days).
 */
export function mpcWorkModelFromText(text: string): MpcWorkModel | "" {
  const t = String(text || "");
  if (!t) return "";
  const hybrid = TEXT_HYBRID.some((p) => p.test(t));
  const remote = TEXT_REMOTE.some((p) => p.test(t));
  const onsite = TEXT_ONSITE.some((p) => p.test(t));
  if (remote) return hybrid || onsite ? "" : "remote";
  if (hybrid) return "hybrid";
  return onsite ? "onsite" : "";
}
