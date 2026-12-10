import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { loadCampaignListStats, tally, EMPTY_STATS } = await import("@/lib/campaigns/list-stats");

describe("campaign list stats", () => {
  it("counts invited, connected and replied per campaign", () => {
    const m = tally([
      { campaign_id: "a", connection_status: "unknown", replied_at: null },
      { campaign_id: "a", connection_status: "pending", replied_at: null },
      { campaign_id: "a", connection_status: "connected", replied_at: "2026-12-01" },
      { campaign_id: "b", connection_status: "connected", replied_at: null },
    ]);
    expect(m.get("a")).toEqual({ total: 3, invited: 2, connected: 1, replied: 1 });
    expect(m.get("b")).toEqual({ total: 1, invited: 1, connected: 1, replied: 0 });
  });

  it("uses the database counts, which are not capped at 1,000 rows", async () => {
    const rpc = vi.fn(async () => ({ data: [{ campaign_id: "a", total: 1372, invited: 10, connected: 4, replied: 1 }], error: null }));
    const m = await loadCampaignListStats({ rpc } as never, ["a", "b"]);
    expect(rpc).toHaveBeenCalledWith("campaign_list_stats", { p_campaigns: ["a", "b"] });
    expect(m.get("a")?.total).toBe(1372);
    expect(m.get("b") ?? EMPTY_STATS).toEqual(EMPTY_STATS);
  });

  it("pages past the row cap when the function is missing", async () => {
    const page = (n: number) => Array.from({ length: n }, () => ({ campaign_id: "a", connection_status: "connected", replied_at: null }));
    const pages = [page(1000), page(372)];
    const range = vi.fn(async () => ({ data: pages.shift() ?? [] }));
    const chain = { select: () => chain, eq: () => chain, order: () => chain, range };
    const db = { rpc: async () => ({ data: null, error: { message: "function not found" } }), from: () => chain };
    const m = await loadCampaignListStats(db as never, ["a"]);
    expect(m.get("a")?.total).toBe(1372);
    expect(range).toHaveBeenCalledTimes(2);
  });

  it("skips the query when there are no campaigns", async () => {
    const rpc = vi.fn();
    expect((await loadCampaignListStats({ rpc } as never, [])).size).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });
});
