import { describe, expect, it } from "vitest";
import { recentContactSentence, summarizeRecentContacts } from "@/lib/campaigns/recent-contact-summary";
import { roundRobinAssign } from "@/lib/campaigns/assignment";

const at = "2026-11-20T10:00:00Z";

describe("recently contacted leads", () => {
  const matches = new Map([
    ["p1", { accountId: "amy", name: "Amy", at }],
    ["p2", { accountId: "amy", name: "Amy", at }],
    ["p3", { accountId: "ben", name: "Ben", at }],
  ]);

  it("counts who contacted them and how many this campaign would skip", () => {
    expect(summarizeRecentContacts(45, matches, ["ben"])).toEqual({
      days: 45,
      count: 3,
      will_skip: 2,
      by_account: [
        { account_id: "amy", name: "Amy", count: 2, is_campaign_sender: false },
        { account_id: "ben", name: "Ben", count: 1, is_campaign_sender: true },
      ],
    });
  });

  it("explains the outcome in one sentence", () => {
    expect(recentContactSentence(summarizeRecentContacts(45, new Map()))).toBeNull();
    expect(recentContactSentence(summarizeRecentContacts(45, matches, ["ben"]))).toBe(
      "3 leads were contacted by one of your accounts in the last 45 days (2 by Amy, 1 by Ben). 1 go to the same account here; 2 will be skipped, because the account that contacted them doesn't send for this campaign.",
    );
    expect(recentContactSentence(summarizeRecentContacts(30, new Map([["p1", { accountId: "amy", name: "Amy", at }]]), []))).toBe(
      "1 lead was contacted by one of your accounts in the last 30 days (1 by Amy). It will be skipped when it's its turn, because none of those accounts sends for this campaign.",
    );
    expect(recentContactSentence(summarizeRecentContacts(45, matches, ["amy", "ben"]))).toMatch(/They go to the same account here/);
  });

  it("the scheduler's preference sends a recently contacted person to the same account", () => {
    const senders = ["amy", "ben", "cat"].map((accountId) => ({ accountId, eligible: true, currentLoad: 0, dailyCapacity: 20 }));
    // The scheduler puts the recent contactor in place of 1st-degree matches.
    const m = roundRobinAssign(["cp1", "cp2", "cp3"], senders, new Map([["cp1", ["cat"]], ["cp2", ["cat"]]]));
    expect(m.get("cp1")).toBe("cat");
    expect(m.get("cp2")).toBe("cat");
  });
});
