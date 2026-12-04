import { describe, expect, it } from "vitest";
import { planRebalance, roundRobinAssign } from "@/lib/campaigns/assignment";

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

function split(holdings: Map<string, string[]>, unassigned: string[] = []) {
  const { release, kept } = planRebalance(holdings);
  const pool = [...release, ...unassigned];
  const assigned = roundRobinAssign(pool, [...holdings.keys()].map((accountId) => ({ accountId, eligible: true, currentLoad: kept.get(accountId) ?? 0, dailyCapacity: 1 })));
  const counts = new Map([...kept]);
  for (const acc of assigned.values()) counts.set(acc, (counts.get(acc) ?? 0) + 1);
  return { release, counts, assigned };
}

describe("planRebalance", () => {
  it("gives a newly added sender an even share of what's left", () => {
    const h = new Map<string, string[]>([
      ["a", ids("a", 100)], ["b", ids("b", 100)], ["c", ids("c", 100)], ["new", []],
    ]);
    const { release, counts } = split(h);
    expect(release).toHaveLength(75);
    expect([...counts.values()].sort()).toEqual([75, 75, 75, 75]);
  });

  it("moves only the newest leads and as few as possible", () => {
    const h = new Map<string, string[]>([["a", ids("a", 4)], ["b", ids("b", 3)], ["c", []]]);
    const { release, counts } = split(h);
    // a keeps 3, b keeps 2: one lead from the end of each moves.
    expect(release.sort()).toEqual(["a3", "b2"]);
    expect([...counts.values()].sort()).toEqual([2, 2, 3]);
  });

  it("is a no-op when already balanced", () => {
    const h = new Map<string, string[]>([["a", ids("a", 5)], ["b", ids("b", 4)], ["c", ids("c", 5)]]);
    expect(planRebalance(h).release).toEqual([]);
  });

  it("spreads a removed sender's leads across the rest", () => {
    const h = new Map<string, string[]>([["a", ids("a", 10)], ["b", ids("b", 10)]]);
    const { counts } = split(h, ids("gone", 10));
    expect([...counts.values()]).toEqual([15, 15]);
  });

  it("handles no senders", () => {
    expect(planRebalance(new Map())).toEqual({ release: [], kept: new Map() });
  });
});
