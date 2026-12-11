/**
 * RecruiterBrain's assessment of a person, judged separately from the play:
 *
 *   fit     how well they match the offer (strong, good, weak, poor, unknown)
 *   timing  how likely a move, or this message, is welcome now (now, soon, later, unknown)
 *
 * each with the evidence behind it, plus a confidence, what's unknown and the
 * risks of the play. Code checks the play against it (consistencyWarnings):
 * a mismatch never changes the play, it sends the draft to a careful review
 * and shows up next to the decision. Pure and client-safe. See notes/recruiter-brain.md.
 */
export const FIT_BANDS = ["strong", "good", "weak", "poor", "unknown"] as const;
export const TIMING_BANDS = ["now", "soon", "later", "unknown"] as const;
export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type FitBand = (typeof FIT_BANDS)[number];
export type TimingBand = (typeof TIMING_BANDS)[number];
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export const FIT_LABEL: Record<FitBand, string> = { strong: "Strong fit", good: "Good fit", weak: "Weak fit", poor: "Poor fit", unknown: "Fit unknown" };
export const TIMING_LABEL: Record<TimingBand, string> = { now: "Timing: now", soon: "Timing: soon", later: "Timing: later", unknown: "Timing unknown" };

export type Assessment = {
  fit: FitBand;
  fitEvidence: string[];
  timing: TimingBand;
  timingEvidence: string[];
  confidence: Confidence;
  unknowns: string[];
  risks: string[];
  /** Mismatches between the play and the assessment, found in code. */
  warnings: string[];
};

/** The model's raw output (snake_case, as in the schemas). */
export type RawAssessment = {
  fit: FitBand;
  fit_evidence: string[];
  timing: TimingBand;
  timing_evidence: string[];
  confidence: Confidence;
  unknowns: string[];
  risks: string[];
};

const MAX_ITEMS = 3;
const MAX_CHARS = 200;
const tidy = (items: string[] | null | undefined) =>
  (items ?? []).map((s) => s.trim().replace(/\s+/g, " ").slice(0, MAX_CHARS)).filter(Boolean).slice(0, MAX_ITEMS);

/**
 * Cleans the model's assessment: a band with no evidence is unknown, and with
 * both unknown the confidence can't be high.
 */
export function normalizeAssessment(raw: RawAssessment | null | undefined): Assessment | null {
  if (!raw) return null;
  const fitEvidence = tidy(raw.fit_evidence);
  const timingEvidence = tidy(raw.timing_evidence);
  const fit: FitBand = FIT_BANDS.includes(raw.fit) && fitEvidence.length ? raw.fit : "unknown";
  const timing: TimingBand = TIMING_BANDS.includes(raw.timing) && timingEvidence.length ? raw.timing : "unknown";
  let confidence: Confidence = CONFIDENCE_LEVELS.includes(raw.confidence) ? raw.confidence : "low";
  if (fit === "unknown" && timing === "unknown") confidence = "low";
  else if ((fit === "unknown" || timing === "unknown") && confidence === "high") confidence = "medium";
  return { fit, fitEvidence: fit === "unknown" ? [] : fitEvidence, timing, timingEvidence: timing === "unknown" ? [] : timingEvidence, confidence, unknowns: tidy(raw.unknowns), risks: tidy(raw.risks), warnings: [] };
}

const MESSAGE_PLAYS = ["pitch", "check_in", "referral_ask", "reengage", "qualify"];

/**
 * Where the play doesn't follow from the assessment. A person's own choice
 * (`forced`) is never second-guessed.
 */
export function consistencyWarnings(play: string, a: Assessment | null, forced = false): string[] {
  if (!a || forced) return [];
  const out: string[] = [];
  if (play === "pitch" && (a.fit === "weak" || a.fit === "poor")) out.push(`Pitching, but fit is rated ${a.fit}`);
  if (play === "pitch" && a.timing === "later") out.push("Pitching, but timing is rated later");
  if ((play === "wait" || play === "none") && a.fit === "strong" && a.timing === "now") out.push("Holding off, but this is a strong fit with timing now");
  if (play === "skip" && a.fit === "strong" && a.timing !== "later") out.push("Skipping a strong fit");
  if (MESSAGE_PLAYS.includes(play) && play !== "qualify" && a.confidence === "low") out.push("Low confidence: little is known about them (qualify asks first)");
  if (play === "qualify" && a.fit === "strong" && a.timing === "now" && a.confidence === "high") out.push("Asking first, though fit and timing are already clear");
  return out;
}

/** "Good fit · Timing: later · medium confidence", for a line next to the reason. */
export function assessmentSummary(a: Assessment | null | undefined): string | null {
  if (!a) return null;
  return `${FIT_LABEL[a.fit]} · ${TIMING_LABEL[a.timing]} · ${a.confidence} confidence`;
}

/** Stored as JSON on outreach_decisions.assessment and reply_plans.assessment (snake_case). */
export function assessmentToRow(a: Assessment | null): Record<string, unknown> | null {
  if (!a) return null;
  return { fit: a.fit, fit_evidence: a.fitEvidence, timing: a.timing, timing_evidence: a.timingEvidence, confidence: a.confidence, unknowns: a.unknowns, risks: a.risks, warnings: a.warnings };
}

export function assessmentFromRow(row: unknown): Assessment | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  if (!FIT_BANDS.includes(r.fit as FitBand) || !TIMING_BANDS.includes(r.timing as TimingBand)) return null;
  return {
    fit: r.fit as FitBand, fitEvidence: list(r.fit_evidence), timing: r.timing as TimingBand, timingEvidence: list(r.timing_evidence),
    confidence: CONFIDENCE_LEVELS.includes(r.confidence as Confidence) ? (r.confidence as Confidence) : "low",
    unknowns: list(r.unknowns), risks: list(r.risks), warnings: list(r.warnings),
  };
}
