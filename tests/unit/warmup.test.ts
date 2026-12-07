import { describe, expect, it } from "vitest";
import { effectiveInviteLimit, isWarmingUp, nextWarmupUntil } from "@/lib/engine/warmup";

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

describe("warm-up switch", () => {
  const now = at("2026-12-07T15:00:00Z");
  it("switching on starts two weeks from now", () => {
    expect(nextWarmupUntil(null, true, now)).toBe("2026-12-21T15:00:00.000Z");
  });
  it("switching on again doesn't restart a warm-up that's running", () => {
    expect(nextWarmupUntil(until, true, now)).toBe(until);
  });
  it("switching on after a finished warm-up starts a new one", () => {
    expect(nextWarmupUntil("2026-12-01T00:00:00Z", true, now)).toBe("2026-12-21T15:00:00.000Z");
  });
  it("switching off ends it", () => {
    expect(nextWarmupUntil(until, false, now)).toBeNull();
  });
});
