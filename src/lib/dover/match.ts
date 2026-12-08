/**
 * Dover helpers (pure, tested): the job id in a Dover job link, a name split
 * into first and last, and the conversation summary sent with the candidate.
 */

/** jobs.dover.com/<company>/<job uuid> (or app.dover.com/... links that carry the job id). */
export function doverJobIdFromLink(link: string | null | undefined): string | null {
  if (!link) return null;
  const m = /dover\.com\/[^\s?#]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(link);
  return m ? m[1].toLowerCase() : null;
}

export function splitName(full: string | null | undefined, email?: string | null): { first: string; last: string } {
  const parts = (full ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return { first: parts[0], last: parts.slice(1).join(" ") };
  if (parts.length === 1) return { first: parts[0], last: "-" };
  const local = (email ?? "").split("@")[0]?.replace(/[._-]+/g, " ").trim();
  const e = local ? local.split(" ") : [];
  return { first: e[0] || "Unknown", last: e.slice(1).join(" ") || "-" };
}

export type TranscriptItem = { direction: "inbound" | "outbound"; text: string; at: string };

/** The comment Dover keeps with the candidate (max 5000 characters): where they came from and the conversation, newest last. */
export function doverComments(a: { campaign: string | null; channel: "linkedin" | "instantly"; via: string | null; profileUrl: string | null; items: TranscriptItem[] }): string {
  const head = [
    `Sourced by Recruitcha outreach (${a.channel === "instantly" ? "email" : "LinkedIn"}).`,
    a.campaign ? `Campaign: ${a.campaign}` : null,
    a.via ? `Via: ${a.via}` : null,
    a.profileUrl ? `LinkedIn: ${a.profileUrl}` : null,
    "",
    "Conversation:",
  ]
    .filter((l) => l !== null)
    .join("\n");
  const budget = 5000 - head.length - 20;
  const lines: string[] = [];
  let used = 0;
  // Newest first until the budget runs out, then put back in order.
  for (const it of [...a.items].reverse()) {
    const line = `\n[${it.at.slice(0, 10)}] ${it.direction === "inbound" ? "Them" : "Us"}: ${it.text.trim().replace(/\s+\n/g, "\n")}`;
    if (used + line.length > budget) {
      if (!lines.length) lines.push(line.slice(0, budget));
      break;
    }
    lines.push(line);
    used += line.length;
  }
  return (head + lines.reverse().join("\n")).slice(0, 5000);
}
