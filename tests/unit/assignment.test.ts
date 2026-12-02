import { describe, expect, it } from "vitest";
import { estimateWorkload, roundRobinAssign } from "@/lib/campaigns/assignment";

describe("round robin assignment", () => {
  it("distributes evenly across eligible senders only", () => {
    const ids = Array.from({ length: 9 }, (_, i) => `p${i}`);
    const m = roundRobinAssign(ids, [
      { accountId: "a", eligible: true, currentLoad: 0, dailyCapacity: 20 },
      { accountId: "b", eligible: true, currentLoad: 0, dailyCapacity: 20 },
      { accountId: "c", eligible: true, currentLoad: 0, dailyCapacity: 20 },
      { accountId: "paused", eligible: false, currentLoad: 0, dailyCapacity: 20 },
    ]);
    const counts = [...m.values()].reduce<Record<string, number>>((acc, a) => ({ ...acc, [a]: (acc[a] ?? 0) + 1 }), {});
    expect(counts).toEqual({ a: 3, b: 3, c: 3 });
  });

  it("accounts for existing load and capacity", () => {
    const m = roundRobinAssign(["p1", "p2", "p3"], [
      { accountId: "a", eligible: true, currentLoad: 10, dailyCapacity: 20 },
      { accountId: "b", eligible: true, currentLoad: 0, dailyCapacity: 20 },
    ]);
    expect([...m.values()]).toEqual(["b", "b", "b"]);
  });

  it("assigns nothing when no sender is eligible (never falls back to other accounts)", () => {
    expect(roundRobinAssign(["p1"], [{ accountId: "a", eligible: false, currentLoad: 0, dailyCapacity: 20 }]).size).toBe(0);
  });

  it("gives a prospect to the sender already connected to them", () => {
    const senders = [
      { accountId: "a", eligible: true, currentLoad: 0, dailyCapacity: 20 },
      { accountId: "b", eligible: true, currentLoad: 5, dailyCapacity: 20 },
      { accountId: "off", eligible: false, currentLoad: 0, dailyCapacity: 20 },
    ];
    const m = roundRobinAssign(["p1", "p2", "p3", "p4"], senders, new Map([["p1", ["b"]], ["p2", ["b", "off"]], ["p3", ["off"]]]));
    expect(m.get("p1")).toBe("b");
    expect(m.get("p2")).toBe("b");
    // Connected only to an ineligible sender: normal round robin.
    expect(m.get("p3")).toBe("a");
    expect(m.get("p4")).toBe("a");
  });

  it("prefers the primary sender among connected senders, but not for cold prospects", () => {
    const senders = [
      { accountId: "me", eligible: true, currentLoad: 50, dailyCapacity: 20 },
      { accountId: "team", eligible: true, currentLoad: 0, dailyCapacity: 20 },
    ];
    const m = roundRobinAssign(["warm", "cold", "teamOnly"], senders, new Map([["warm", ["me", "team"]], ["teamOnly", ["team"]]]), "me");
    expect(m.get("warm")).toBe("me");
    expect(m.get("cold")).toBe("team");
    expect(m.get("teamOnly")).toBe("team");
    // A primary sender that isn't eligible on the campaign is ignored.
    expect(roundRobinAssign(["warm"], [senders[1]], new Map([["warm", ["me", "team"]]]), "me").get("warm")).toBe("team");
  });

  it("estimates workload from limits", () => {
    expect(estimateWorkload({ prospects: 100, stepsPerProspect: 3, hasConnectionStep: true, senders: [{ dailyActionCeiling: 50, dailyInviteCeiling: 20 }, { dailyActionCeiling: 50, dailyInviteCeiling: 20 }] })).toEqual({ actions: 300, days: 3 });
    expect(estimateWorkload({ prospects: 10, stepsPerProspect: 1, hasConnectionStep: false, senders: [] }).days).toBeNull();
  });
});
