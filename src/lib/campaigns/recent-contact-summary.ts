/** Recent contact by a sender account: pure helpers shared with the browser (unit tested). */

export type RecentContact = { accountId: string; name: string; at: string };

export type RecentContactSummary = {
  /** The workspace's contact cooldown; 0 means the check is off. */
  days: number;
  /** Leads a sender account contacted within the cooldown. */
  count: number;
  /**
   * Of those, how many were contacted by an account that isn't a sender on
   * this campaign. They're skipped at send time; the rest go to the account
   * that already contacted them.
   */
  will_skip: number;
  by_account: { account_id: string; name: string; count: number; is_campaign_sender: boolean }[];
};

export function summarizeRecentContacts(days: number, matches: Map<string, RecentContact>, campaignSenderIds: Iterable<string> = []): RecentContactSummary {
  const senders = new Set(campaignSenderIds);
  const per = new Map<string, { name: string; count: number }>();
  let willSkip = 0;
  for (const m of matches.values()) {
    if (!senders.has(m.accountId)) willSkip++;
    const e = per.get(m.accountId) ?? { name: m.name, count: 0 };
    e.count++;
    per.set(m.accountId, e);
  }
  return {
    days,
    count: matches.size,
    will_skip: willSkip,
    by_account: [...per.entries()]
      .map(([id, e]) => ({ account_id: id, name: e.name, count: e.count, is_campaign_sender: senders.has(id) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
  };
}

/** "8 by Amy, 4 by Ben" */
export function describeContactors(s: Pick<RecentContactSummary, "by_account">): string {
  return s.by_account.map((a) => `${a.count} by ${a.name}`).join(", ");
}

/** One sentence for the app and for AI assistants. Null when nobody was contacted recently. */
export function recentContactSentence(s: RecentContactSummary): string | null {
  if (s.count === 0) return null;
  const lead = s.count === 1 ? "1 lead was" : `${s.count} leads were`;
  const kept = s.count - s.will_skip;
  const tail =
    s.will_skip === s.count
      ? `${s.count === 1 ? "It" : "They"} will be skipped when it's ${s.count === 1 ? "its" : "their"} turn, because none of those accounts sends for this campaign.`
      : s.will_skip === 0
        ? `${s.count === 1 ? "It goes" : "They go"} to the same account here, so nobody gets a second sender.`
        : `${kept} go to the same account here; ${s.will_skip} will be skipped, because the account that contacted them doesn't send for this campaign.`;
  return `${lead} contacted by one of your accounts in the last ${s.days} days (${describeContactors(s)}). ${tail}`;
}
