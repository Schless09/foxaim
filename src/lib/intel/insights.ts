/**
 * What has worked: reply rates of each play, overall and per segment (time in
 * role, seniority), from outreach_play_outcomes, plus a few messages that got
 * a positive reply. Fed back to RecruiterBrain when it picks a play, and shown on the
 * Drafts page. Groups with fewer than MIN_SAMPLE sends are left out: too few
 * to mean anything.
 *
 * The aggregation is pure; loading is a single query.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { TENURE_LABEL, type Segment, type Seniority, type TenureBucket } from "./positions";

export const PLAYS = ["pitch", "check_in", "referral_ask", "reengage", "qualify", "wait", "skip", "suppress"] as const;
export type Play = (typeof PLAYS)[number];
export const MESSAGE_PLAYS = ["pitch", "check_in", "referral_ask", "reengage", "qualify"] as const;
export type MessagePlay = (typeof MESSAGE_PLAYS)[number];
export const isMessagePlay = (p: string): p is MessagePlay => (MESSAGE_PLAYS as readonly string[]).includes(p);

export const PLAY_LABEL: Record<Play, string> = {
  pitch: "Pitch",
  check_in: "Check in",
  referral_ask: "Ask for referrals",
  reengage: "Re-engage",
  qualify: "Qualify (ask first)",
  wait: "Wait",
  skip: "Skip",
  suppress: "Suppress everywhere",
};

export const MIN_SAMPLE = 5;
export const POSITIVE_INTENTS = ["interested", "referral"];
const INSIGHT_DAYS = 180;

export type OutcomeRow = {
  play: string;
  segment: Partial<Segment> | null;
  sent_at: string | null;
  replied_at: string | null;
  reply_intent: string | null;
  message: string | null;
};

export type PlayStat = { play: MessagePlay; group: string; sent: number; replied: number; positive: number };
export type Insights = { overall: PlayStat[]; bySegment: PlayStat[]; examples: { play: MessagePlay; group: string; message: string; intent: string }[]; totalSent: number };

const SENIORITY_LABEL: Record<Seniority, string> = { junior: "junior", mid: "mid-level", senior: "senior", lead: "staff / lead", manager: "managers", exec: "executives", unknown: "seniority unknown" };

export function segmentGroups(s: Partial<Segment> | null | undefined): string[] {
  const out: string[] = [];
  if (s?.tenure && s.tenure !== "unknown") out.push(TENURE_LABEL[s.tenure as TenureBucket] ?? s.tenure);
  if (s?.seniority && s.seniority !== "unknown") out.push(SENIORITY_LABEL[s.seniority as Seniority] ?? s.seniority);
  return out;
}

export function summarizeOutcomes(rows: OutcomeRow[]): Insights {
  const overall = new Map<string, PlayStat>();
  const bySeg = new Map<string, PlayStat>();
  const examples: Insights["examples"] = [];
  let totalSent = 0;
  const bump = (m: Map<string, PlayStat>, play: MessagePlay, group: string, r: OutcomeRow) => {
    const k = `${play}|${group}`;
    const s = m.get(k) ?? { play, group, sent: 0, replied: 0, positive: 0 };
    s.sent++;
    if (r.replied_at) s.replied++;
    if (r.reply_intent && POSITIVE_INTENTS.includes(r.reply_intent)) s.positive++;
    m.set(k, s);
  };
  for (const r of rows) {
    if (!r.sent_at || !isMessagePlay(r.play)) continue;
    totalSent++;
    bump(overall, r.play, "everyone", r);
    const groups = segmentGroups(r.segment);
    for (const g of groups) bump(bySeg, r.play, g, r);
    if (r.message && r.reply_intent && POSITIVE_INTENTS.includes(r.reply_intent) && examples.length < 6) {
      examples.push({ play: r.play, group: groups.join(", ") || "everyone", message: r.message.slice(0, 600), intent: r.reply_intent });
    }
  }
  const rank = (a: PlayStat, b: PlayStat) => a.group.localeCompare(b.group) || b.replied / b.sent - a.replied / a.sent;
  return {
    overall: [...overall.values()].filter((s) => s.sent >= MIN_SAMPLE).sort(rank),
    bySegment: [...bySeg.values()].filter((s) => s.sent >= MIN_SAMPLE).sort(rank),
    examples,
    totalSent,
  };
}

const pct = (n: number, d: number) => `${Math.round((100 * n) / Math.max(1, d))}%`;
const line = (s: PlayStat) => `- ${PLAY_LABEL[s.play]}${s.group === "everyone" ? "" : ` with ${s.group}`}: ${s.sent} sent, ${pct(s.replied, s.sent)} replied, ${pct(s.positive, s.sent)} positive`;

/**
 * For the prompt: overall results, then the groups this prospect is in, then
 * up to 3 messages that worked. Null when there's nothing with enough sends.
 */
export function renderInsights(i: Insights, segment?: Partial<Segment> | null): string | null {
  if (!i.overall.length && !i.bySegment.length) return null;
  const mine = new Set(segmentGroups(segment));
  const out = [`Results of this team's AI plays (last ${INSIGHT_DAYS} days, replies within 30 days of the send):`];
  for (const s of i.overall) out.push(line(s));
  const relevant = i.bySegment.filter((s) => mine.has(s.group));
  if (relevant.length) {
    out.push("For people like this prospect:");
    for (const s of relevant) out.push(line(s));
  }
  const ex = i.examples.filter((e) => e.group.split(", ").some((g) => mine.has(g))).concat(i.examples).filter((e, k, a) => a.indexOf(e) === k).slice(0, 3);
  if (ex.length) {
    out.push("Messages that got a positive reply (for tone and angle; never copy them):");
    for (const e of ex) out.push(`- [${PLAY_LABEL[e.play]}, ${e.group}] "${e.message.replace(/\s+/g, " ")}"`);
  }
  return out.join("\n");
}

export async function loadInsights(db: SupabaseClient, workspaceId: string, now = new Date()): Promise<Insights> {
  const since = new Date(now.getTime() - INSIGHT_DAYS * 86400_000).toISOString();
  const { data, error } = await db
    .from("outreach_play_outcomes")
    .select("play, segment, sent_at, replied_at, reply_intent, message")
    .eq("workspace_id", workspaceId)
    .gt("decided_at", since)
    .not("sent_at", "is", null)
    .order("decided_at", { ascending: false })
    .limit(5000);
  if (error) throw new Error(`outcomes failed: ${error.message}`);
  return summarizeOutcomes((data ?? []) as OutcomeRow[]);
}
