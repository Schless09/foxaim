/**
 * The write-up's text (pure, tested). A draft is stored in a compact form that fits Slack's edit
 * box: "[4:04]" stands for a link to that moment of the recording and "@Mike" for a mention.
 * Rendering expands both, for Slack or as HTML for the ATS note.
 */
import type { ScorecardClient } from "./clients";

export type ScorecardSections = {
  background: string[];
  strongest_signal: string[];
  concerns: string[];
  target_comp: string[];
  work_auth: string[];
  why: string[];
  suggestion_reason: string;
};

export type WriteUp = {
  candidateName: string;
  linkedinUrl: string | null;
  role: string;
  verdictLabel: string;
  occurredAt: string;
  durationSeconds: number | null;
  shareUrl: string;
  atsUrl: string | null;
  atsName: string;
  /** Where the candidate came from, as the ATS lists it. */
  source: string | null;
  body: string;
};

const TIME = /\(?\[(\d{1,2}(?::\d{2}){1,2})\]\)?/g;

export function timeToSeconds(t: string): number {
  return t.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

export function secondsToTime(total: number): string {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** No em dashes, and no timestamps that aren't in the transcript. */
export function cleanLine(line: string, moments: Set<number>): string {
  return line
    .replace(TIME, (all, t: string) => (moments.has(timeToSeconds(t)) ? `[${t}]` : ""))
    .replace(/([\dKkM%])\s*[\u2013\u2014]\s*(?=[$\d])/g, "$1 to ")
    .replace(/\s*[\u2013\u2014]\s*/g, ", ")
    .replace(/\*\*/g, "*")
    .replace(/\s+/g, " ")
    .replace(/ +([.,;:])/g, "$1")
    .replace(/^[•*-]\s+/, "")
    .trim();
}

export function buildBody(s: ScorecardSections, client: ScorecardClient, suggestion: string, moments: Set<number>): string {
  const section = (heading: string, lines: string[]) => {
    const bullets = lines.map((l) => cleanLine(l, moments)).filter(Boolean);
    return bullets.length ? `*${heading}*\n${bullets.map((b) => `• ${b}`).join("\n")}` : null;
  };
  return [
    section("Background", s.background),
    section("Strongest signal", s.strongest_signal),
    section("Concerns", s.concerns),
    section("Target comp", s.target_comp.length ? s.target_comp : ["Not discussed"]),
    section("Work auth", s.work_auth),
    section(client.whyHeading, s.why),
    section("Suggestion", [`${suggestion} ${s.suggestion_reason}`]),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const escSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escHtml = (s: string) => escSlack(s).replace(/"/g, "&quot;");
const slackLink = (url: string, text: string) => `<${escSlack(url).replace(/\|/g, "%7C")}|${escSlack(text).replace(/\|/g, "/")}>`;
const htmlLink = (url: string, text: string) => `<a href="${escHtml(url)}">${escHtml(text)}</a>`;

function momentUrl(shareUrl: string, t: string): string {
  return `${shareUrl}${shareUrl.includes("?") ? "&" : "?"}timestamp=${timeToSeconds(t)}`;
}

function headerParts(w: WriteUp) {
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" }).format(new Date(w.occurredAt));
  const minutes = w.durationSeconds ? ` (${Math.max(1, Math.round(w.durationSeconds / 60))} min)` : "";
  return { profile: w.linkedinUrl ?? w.atsUrl, title: `: ${w.role} (${w.verdictLabel})`, screen: `Recruiter screen, ${day}${minutes}: ` };
}

export function renderSlack(w: WriteUp, client: ScorecardClient): string {
  const h = headerParts(w);
  const name = h.profile ? slackLink(h.profile, w.candidateName) : escSlack(w.candidateName);
  const body = escSlack(w.body)
    .replace(TIME, (_, t: string) => `(${slackLink(momentUrl(w.shareUrl, t), t)})`)
    .replace(/@([A-Z][a-z]+)\b/g, (all, who: string) => (Object.hasOwn(client.people, who) ? `<@${client.people[who]}>` : all));
  const links = [slackLink(w.shareUrl, "Fathom recording"), w.atsUrl ? slackLink(w.atsUrl, `${w.atsName} profile`) : null].filter(Boolean).join(" | ");
  return `*${name}${escSlack(h.title)}*\n${h.screen}${links}${w.source ? `\nSource: ${escSlack(w.source)}` : ""}\n\n${body}`;
}

type RichText = Record<string, unknown>;
const unescSlack = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const RICH = /<@(\w+)>|<([^|<>\s]+)\|([^<>]*)>|(?<![\w*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\w*])|https?:\/\/[^\s<>*|]*[^\s<>*|.,;:!?)]/g;

function richInline(text: string, bold = false): RichText[] {
  const style = bold ? { style: { bold: true } } : {};
  const out: RichText[] = [];
  const add = (t: string) => t && out.push({ type: "text", text: unescSlack(t), ...style });
  let at = 0;
  for (const m of text.matchAll(RICH)) {
    add(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) out.push({ type: "user", user_id: m[1], ...style });
    else if (m[2]) out.push({ type: "link", url: unescSlack(m[2]), text: unescSlack(m[3]), ...style });
    else if (m[4]) out.push(...richInline(m[4], true));
    else out.push({ type: "link", url: unescSlack(m[0]), ...style });
  }
  add(text.slice(at));
  return out;
}

/** renderSlack's text as a rich text block. Its bullets are real Slack lists, which indent and wrap like typed ones; "\u2022" in plain text doesn't. */
export function richTextBlock(text: string): { type: "rich_text"; elements: RichText[] } {
  const elements: RichText[] = [];
  let lines: string[] = [];
  let bullets = null as { indent: number; items: RichText[] } | null;
  const endLines = (beforeList: boolean) => {
    const inline = richInline(lines.join("\n") + (beforeList && lines.length ? "\n" : ""));
    if (inline.length) elements.push({ type: "rich_text_section", elements: inline });
    lines = [];
  };
  for (const line of text.split("\n")) {
    const m = /^(\s*)[\u2022\u25e6]\s+(.*\S)/.exec(line);
    if (!m) {
      bullets = null;
      lines.push(line);
      continue;
    }
    if (!bullets) endLines(true);
    const indent = m[1] ? 1 : 0;
    if (bullets?.indent !== indent) {
      bullets = { indent, items: [] };
      elements.push({ type: "rich_text_list", style: "bullet", indent, elements: bullets.items });
    }
    bullets.items.push({ type: "rich_text_section", elements: richInline(m[2]) });
  }
  endLines(false);
  return { type: "rich_text", elements };
}

export function renderHtml(w: WriteUp): string {
  const h = headerParts(w);
  const name = h.profile ? htmlLink(h.profile, w.candidateName) : escHtml(w.candidateName);
  const body = escHtml(w.body)
    .replace(TIME, (_, t: string) => `(${htmlLink(momentUrl(w.shareUrl, t), t)})`)
    .replace(/@([A-Z][a-z]+)\b/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "<b>$1</b>")
    .replace(/\n/g, "<br>");
  return `<b>${name}${escHtml(h.title)}</b><br>${h.screen}${htmlLink(w.shareUrl, "Fathom recording")}<br><br>${body}`;
}

const plain = (s: string) => s.replace(TIME, "($1)").replace(/@([A-Z][a-z]+)\b/g, "$1").replace(/\*([^*\n]+)\*/g, "$1").replace(/^• /gm, "- ").trim();

/** The write-up as one plain-text note. */
export function renderPlain(w: WriteUp): string {
  const h = headerParts(w);
  return `${w.candidateName}${h.title}\n${h.screen}${w.shareUrl}\n\n${plain(w.body)}`;
}

/** The write-up as plain text in the three boxes of a Dover scorecard. */
export function scorecardAnswers(w: WriteUp): { summary: string; strengths: string; concerns: string } {
  const h = headerParts(w);
  const parts = new Map<string, string>([["", ""]]);
  let heading = "";
  for (const line of w.body.split("\n")) {
    const m = /^\*([^*]+)\*$/.exec(line.trim());
    if (m) parts.set((heading = m[1].trim()), "");
    else parts.set(heading, `${parts.get(heading)}${line}\n`);
  }
  const take = (name: string) => {
    const text = plain(parts.get(name) ?? "");
    parts.delete(name);
    return text;
  };
  const strengths = take("Strongest signal");
  const concerns = take("Concerns");
  const rest = [...parts].map(([name, text]) => [name, plain(text)].filter(Boolean).join("\n")).filter(Boolean);
  return { summary: [`${w.candidateName}${h.title}\n${h.screen}${w.shareUrl}`, ...rest].join("\n\n"), strengths, concerns };
}

/** Cuts text at line ends into pieces of at most `max` characters (Slack's limits). Joining them with a newline gives the text back, unless one line is longer than `max`. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  for (const line of text.split("\n")) {
    if (cur !== null && cur.length + 1 + line.length <= max) {
      cur += `\n${line}`;
      continue;
    }
    if (cur !== null) out.push(cur);
    let rest = line;
    while (rest.length > max) {
      out.push(rest.slice(0, max));
      rest = rest.slice(max);
    }
    cur = rest;
  }
  if (cur !== null) out.push(cur);
  return out;
}

export function normalizeLinkedInInput(value: string | null | undefined): { ok: true; url: string | null } | { ok: false } {
  const v = value?.trim();
  if (!v) return { ok: true, url: null };
  const m = /^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#\s|<>]+)/i.exec(v);
  return m ? { ok: true, url: `https://www.linkedin.com/in/${m[1]}` } : { ok: false };
}
