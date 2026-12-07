import { describe, expect, it } from "vitest";
import { pickOwner } from "@/lib/campaigns/owner-pick";

describe("relationship owner rotation", () => {
  it("picks the owner with the fewest requests so far", () => {
    expect(pickOwner([
      { accountId: "drew", usable: true, load: 3 },
      { accountId: "andy", usable: true, load: 2 },
    ])).toBe("andy");
  });

  it("breaks ties in the campaign's owner order, so requests alternate", () => {
    const owners = ["drew", "andy", "third"];
    const loads = new Map(owners.map((o) => [o, 0]));
    const picked: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = pickOwner(owners.map((o) => ({ accountId: o, usable: true, load: loads.get(o)! })))!;
      loads.set(id, loads.get(id)! + 1);
      picked.push(id);
    }
    expect(picked).toEqual(["drew", "andy", "third", "drew", "andy", "third"]);
  });

  it("skips owners who can't send right now", () => {
    expect(pickOwner([
      { accountId: "drew", usable: false, load: 0 },
      { accountId: "andy", usable: true, load: 5 },
    ])).toBe("andy");
  });

  it("still queues with an unavailable owner when nobody can send (it waits for them)", () => {
    expect(pickOwner([{ accountId: "drew", usable: false, load: 0 }])).toBe("drew");
    expect(pickOwner([])).toBeNull();
  });
});
