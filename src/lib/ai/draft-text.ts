/** Pure post-processing for AI-written messages. */

/**
 * House style: never an em dash (or an en dash used as one). Replaced
 * deterministically so it holds even when the model ignores the instruction.
 *   "Great—thanks" -> "Great, thanks"    "9–5" -> "9-5"    "Mon–Fri" -> "Mon-Fri"
 */
export function removeDashes(text: string): string {
  return text
    .replace(/(\d)\s*[–—]\s*(\d)/g, "$1-$2") // numeric ranges: 9–5
    .replace(/([\p{L}\p{N}])–([\p{L}\p{N}])/gu, "$1-$2") // unspaced en dash is a range: Mon–Fri
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/,\s*([,.!?;:])/g, "$1")
    .replace(/^,\s*/gm, "")
    .replace(/[ \t]+\n/g, "\n");
}

/** Leftover template placeholders like [Name], {{company}} or <calendar link>. */
export function hasPlaceholder(text: string): boolean {
  return /\[[^\]\n]{1,40}\]|\{\{[^}]*\}\}|<(?:[a-z ]{2,30}(?:link|name|date|time)[a-z ]{0,20})>/i.test(text);
}

export type CleanDraft = { subject: string | null; body: string; needsReview: boolean; reviewReason: string | null };

export type SubjectRule = "required" | "optional" | "none";

/** Cleans a model draft and decides whether a person must look at it before it's sent. */
export function cleanDraft(d: { subject: string | null; body: string; needs_review: boolean; review_reason: string | null }, subjectRule: SubjectRule): CleanDraft {
  const body = removeDashes(d.body).replace(/\n{3,}/g, "\n\n").trim().slice(0, 8000);
  const subject = subjectRule !== "none" && d.subject ? removeDashes(d.subject).replace(/\s+/g, " ").trim().slice(0, 200) || null : null;
  const reasons: string[] = [];
  if (d.needs_review) reasons.push(d.review_reason?.trim() || "The AI asked for a review");
  if (!body) reasons.push("The draft is empty");
  if (hasPlaceholder(`${subject ?? ""}\n${body}`)) reasons.push("The draft contains a placeholder to fill in");
  if (subjectRule === "required" && !subject) reasons.push("The email has no subject");
  return { subject, body, needsReview: reasons.length > 0, reviewReason: reasons.length ? reasons.join(". ") : null };
}
