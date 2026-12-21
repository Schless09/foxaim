/**
 * Instantly payloads (pure, tested): webhook deliveries and email rows from
 * the API, normalized to what the Unibox stores. No secrets, no I/O.
 */

/** Instantly `ue_type`: 1 campaign email, 2 received, 3 sent from the Unibox, 4 scheduled. */
const UE_RECEIVED = 2;

export type InstantlyEmail = {
  id: string;
  threadId: string | null;
  orgId: string | null;
  campaignId: string | null;
  mailbox: string | null;
  lead: string | null;
  fromLead: boolean;
  subject: string | null;
  text: string;
  at: string;
  isAutoReply: boolean;
  senderLabel: string | null;
};

export type InstantlyWebhook = {
  eventType: string;
  orgId: string | null;
  emailId: string | null;
  threadId: string | null;
  campaignId: string | null;
  campaignName: string | null;
  mailbox: string | null;
  leadEmail: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  jobTitle: string | null;
  linkedinUrl: string | null;
  subject: string | null;
  text: string | null;
  at: string | null;
};

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => {
  if (typeof v === "number") return String(v);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
};
const lower = (v: unknown) => str(v)?.toLowerCase() ?? null;

/** Plain text from an HTML email body: line breaks kept, tags and quoted history dropped. */
export function htmlToText(html: string): string {
  return decode(
    html
      .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<blockquote[\s\S]*$/i, "")
      .replace(/<div class="gmail_quote[\s\S]*$/i, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decode(s: string) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Drops the quoted earlier messages a mail client appends ("On Mon, ... wrote:",
 * "-----Original Message-----", lines starting with ">"), so a thread doesn't
 * repeat itself in every bubble.
 */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const joined = `${l} ${lines[i + 1] ?? ""}`;
    if (/^\s*On .{4,200}wrote:\s*$/i.test(l) || /^\s*On .{4,200}\s*$/i.test(l) && /wrote:\s*$/i.test(joined)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^_{5,}\s*$/.test(l) || /^From: .+/.test(l) && /^(Sent|Date): /m.test(lines.slice(i, i + 4).join("\n"))) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The thread id inside a Unibox link (`...thread_search=thread:<id>`). */
export function threadIdFromUniboxUrl(url: string | null): string | null {
  if (!url) return null;
  const m = /thread(?:_search=thread)?:([A-Za-z0-9_-]{6,})/.exec(decodeURIComponent(url));
  return m ? m[1] : null;
}

function bodyText(row: Record<string, unknown>): string {
  const body = rec(row.body);
  const text = str(body?.text);
  if (text) return stripQuoted(text);
  const html = str(body?.html);
  if (html) return stripQuoted(htmlToText(html));
  return stripQuoted(str(row.content_preview) ?? "");
}

/** One email row from GET /emails. Null when it has no id. */
export function parseEmail(raw: unknown): InstantlyEmail | null {
  const row = rec(raw);
  const id = str(row?.id);
  if (!row || !id) return null;
  const fromLead = row.ue_type === UE_RECEIVED;
  const mailbox = lower(row.eaccount) ?? (fromLead ? null : lower(row.from_address_email));
  return {
    id,
    threadId: str(row.thread_id),
    orgId: str(row.organization_id),
    campaignId: str(row.campaign_id),
    mailbox,
    lead: lower(row.lead),
    fromLead,
    subject: str(row.subject),
    text: bodyText(row),
    at: str(row.timestamp_email) ?? str(row.timestamp_created) ?? new Date(0).toISOString(),
    isAutoReply: row.is_auto_reply === 1 || row.is_auto_reply === true,
    senderLabel: fromLead ? lower(row.from_address_email) ?? lower(row.lead) : mailbox,
  };
}

/** A webhook delivery (reply_received and friends), flat or nested under data / resource. */
export function parseWebhook(raw: unknown): InstantlyWebhook | null {
  const top = rec(raw);
  if (!top) return null;
  const d = rec(top.data) ?? rec(top.resource) ?? top;
  const pick = (k: string) => str(d[k]) ?? str(top[k]);
  const eventType = (pick("event_type") ?? "").toLowerCase();
  if (!eventType) return null;
  const text = pick("reply_text") ?? (pick("reply_html") ? htmlToText(pick("reply_html")!) : null) ?? pick("reply_text_snippet");
  return {
    eventType,
    orgId: pick("workspace") ?? pick("organization_id"),
    emailId: pick("email_id"),
    threadId: pick("thread_id") ?? threadIdFromUniboxUrl(pick("unibox_url")),
    campaignId: pick("campaign_id"),
    campaignName: pick("campaign_name"),
    mailbox: (pick("email_account") ?? pick("eaccount"))?.toLowerCase() ?? null,
    leadEmail: (pick("lead_email") ?? pick("email"))?.toLowerCase() ?? null,
    firstName: pick("firstName") ?? pick("first_name"),
    lastName: pick("lastName") ?? pick("last_name"),
    companyName: pick("companyName") ?? pick("company_name"),
    jobTitle: pick("jobTitle") ?? pick("job_title"),
    // Lead variables keep the casing of the uploaded column (linkedIn, LinkedIn URL, linkedin_url...), so match any key naming LinkedIn.
    linkedinUrl: normalizeLinkedin(pickLinkedin(d) ?? pickLinkedin(top) ?? pick("website")),
    subject: pick("reply_subject") ?? pick("email_subject"),
    text: text ? stripQuoted(text) : null,
    at: pick("timestamp"),
  };
}

/** The first value under a key that names LinkedIn, in any case or spelling, that holds a profile URL. */
function pickLinkedin(o: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(o)) {
    if (!/linked_?in/i.test(k)) continue;
    const url = normalizeLinkedin(str(v));
    if (url) return url;
  }
  return null;
}

function normalizeLinkedin(v: string | null): string | null {
  if (!v || !/linkedin\.com\/in\//i.test(v)) return null;
  return v.startsWith("http") ? v : `https://${v}`;
}

/** Dedupe key for a delivery: the same email and event never processes twice. */
export function webhookIdempotencyKey(w: InstantlyWebhook, raw: string): string {
  if (w.emailId) return `${w.eventType}:${w.emailId}`;
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) | 0;
  return `${w.eventType}:${w.leadEmail ?? "?"}:${w.at ?? "?"}:${h}`;
}

/** "Re: " once, never "Re: Re: ". */
export function replySubject(subject: string | null | undefined): string {
  const s = (subject ?? "").trim();
  if (!s) return "Re: your note";
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/** Display name for a lead: their name, else the part of the address before the @. */
export function leadDisplayName(w: { firstName?: string | null; lastName?: string | null; leadEmail?: string | null }): string {
  const n = [w.firstName, w.lastName].filter(Boolean).join(" ").trim();
  if (n) return n;
  return w.leadEmail?.split("@")[0] ?? "Email lead";
}
