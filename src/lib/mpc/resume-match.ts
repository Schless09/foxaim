/**
 * Which candidate a resume belongs to. Strict on purpose: a wrong match puts someone else's
 * history in a profile, so anything short of one clear match waits for the recruiter.
 *   1. An email in the resume (or the Slack message) that is a candidate's email.
 *   2. Otherwise a candidate's full name in the file name, the message, or the top of the resume.
 */
export type MatchableCandidate = { id: string; full_name: string; primary_email: string | null; emails: string[] | null };

export function normalizeName(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function matchResume(
  candidates: MatchableCandidate[],
  input: { emails: string[]; filename: string; messageText?: string | null; resumeText: string },
): string | null {
  const emails = new Set(input.emails.map((e) => e.toLowerCase()));
  const byEmail = candidates.filter((c) => [c.primary_email, ...(c.emails ?? [])].some((e) => e && emails.has(e.toLowerCase())));
  if (byEmail.length === 1) return byEmail[0].id;
  if (byEmail.length > 1) return null;

  const haystack = ` ${normalizeName([input.filename.replace(/\.[a-z0-9]+$/i, ""), input.messageText ?? "", input.resumeText.slice(0, 400)].join(" "))} `;
  const byName = candidates.filter((c) => {
    const name = normalizeName(c.full_name);
    // Two words at least: "Jane" alone matches too much.
    return name.includes(" ") && haystack.includes(` ${name} `);
  });
  return byName.length === 1 ? byName[0].id : null;
}
