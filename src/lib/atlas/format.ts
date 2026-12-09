/** Atlas sync: pure helpers (unit tested). */

export const MAX_ATTEMPTS = 6;
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 720];

/** Minutes to wait before attempt `attempts + 1`. */
export function backoffMinutes(attempts: number) {
  return BACKOFF_MINUTES[Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1];
}

export function splitName(full: string): { first: string | null; last: string | null } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: null, last: null };
  return { first: parts[0], last: parts.slice(1).join(" ") || null };
}

export type NoteMessage = { direction: "inbound" | "outbound"; body: string; sent_at: string };

const NOTE_LIMIT = 4000;

/** The note added to the person in Atlas. */
export function atlasNote(a: {
  senderName: string | null;
  attendeeName: string | null;
  campaignName: string | null;
  audienceLabel: string;
  messages: NoteMessage[];
  link: string | null;
}): string {
  const them = a.attendeeName?.split(/\s+/)[0] || "They";
  const us = a.senderName ?? "Our account";
  const head = `Replied on LinkedIn to ${a.senderName ?? "one of our accounts"}${a.campaignName ? ` (campaign "${a.campaignName}", ${a.audienceLabel})` : ` (${a.audienceLabel})`}. Synced from Foxaim.`;
  const lines = a.messages
    .filter((m) => m.body.trim())
    .map((m) => `${m.sent_at.slice(0, 10)} ${m.direction === "outbound" ? us : them}: ${m.body.trim().replace(/\s+\n/g, "\n")}`);
  const tail = a.link ? `\n\nConversation: ${a.link}` : "";
  let body = lines.join("\n\n");
  const room = NOTE_LIMIT - head.length - tail.length - 4;
  // Keep the most recent messages when the conversation is long.
  if (body.length > room) body = "…" + body.slice(body.length - room + 1);
  return `${head}${body ? `\n\n${body}` : ""}${tail}`;
}

/** The note for one later message, once the person is already in Atlas. */
export function atlasReplyNote(a: {
  direction: "inbound" | "outbound";
  channel: "linkedin" | "instantly";
  senderName: string | null;
  attendeeName: string | null;
  campaignName: string | null;
  at: string;
  text: string;
  link: string | null;
}): string {
  const them = a.attendeeName?.trim() || "They";
  const us = a.senderName ?? "Our account";
  const where = a.channel === "instantly" ? "by email" : "on LinkedIn";
  const head =
    (a.direction === "inbound" ? `${them} replied ${where} to ${us}` : `${us} replied ${where} to ${them}`) +
    `${a.campaignName ? ` (campaign "${a.campaignName}")` : ""}, ${a.at.slice(0, 16).replace("T", " ")} UTC. Synced from Foxaim.`;
  const tail = a.link ? `\n\nConversation: ${a.link}` : "";
  const room = NOTE_LIMIT - head.length - tail.length - 2;
  let body = a.text.trim();
  if (body.length > room) body = body.slice(0, room - 1) + "…";
  return `${head}\n\n${body}${tail}`;
}
