import { describe, expect, it } from "vitest";
import { effectiveInviteLimit, isWarmingUp } from "@/lib/engine/warmup";

const until = "2026-12-21T12:00:00Z"; // warm-up started 2026-12-07T12:00Z
const at = (iso: string) => new Date(iso);

describe("new account warm-up", () => {
  it("sends at most 8 requests a day in the first week", () => {
    expect(effectiveInviteLimit({ daily_invite_limit: 20, warmup_until: until }, at("2026-12-08T18:00:00Z"))).toBe(8);
  });
  it("sends at most 14 in the second week", () => {
    expect(effectiveInviteLimit({ daily_invite_limit: 20, warmup_until: until }, at("2026-12-15T18:00:00Z"))).toBe(14);
  });
  it("uses the account's own limit after warm-up", () => {
    expect(effectiveInviteLimit({ daily_invite_limit: 20, warmup_until: until }, at("2026-12-21T12:00:00Z"))).toBe(20);
    expect(isWarmingUp({ warmup_until: until }, at("2026-12-21T12:00:00Z"))).toBe(false);
  });
  it("never raises a lower limit the account already has", () => {
    expect(effectiveInviteLimit({ daily_invite_limit: 5, warmup_until: until }, at("2026-12-15T18:00:00Z"))).toBe(5);
  });
  it("doesn't apply to accounts without a warm-up", () => {
    expect(effectiveInviteLimit({ daily_invite_limit: 20, warmup_until: null }, at("2026-12-08T18:00:00Z"))).toBe(20);
    expect(isWarmingUp({ warmup_until: null })).toBe(false);
  });
});
