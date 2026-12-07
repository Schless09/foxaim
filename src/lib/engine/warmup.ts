/**
 * Warm-up for newly connected LinkedIn accounts. Mirrors the database function
 * engine_invite_limit, which is what actually enforces it when a send is
 * claimed: until warmup_until an account sends at most 8 connection requests a
 * day in its first week and 14 in its second, or its own limit if lower.
 */
export const WARMUP_FIRST_WEEK_INVITES = 8;
export const WARMUP_SECOND_WEEK_INVITES = 14;
const WEEK_MS = 7 * 86400_000;

export function effectiveInviteLimit(s: { daily_invite_limit: number; warmup_until?: string | null }, now: Date = new Date()): number {
  if (!s.warmup_until) return s.daily_invite_limit;
  const until = Date.parse(s.warmup_until);
  if (Number.isNaN(until) || now.getTime() >= until) return s.daily_invite_limit;
  const cap = now.getTime() < until - WEEK_MS ? WARMUP_FIRST_WEEK_INVITES : WARMUP_SECOND_WEEK_INVITES;
  return Math.min(s.daily_invite_limit, cap);
}

/** Whether the account is still warming up at `now`. */
export function isWarmingUp(s: { warmup_until?: string | null }, now: Date = new Date()): boolean {
  return Boolean(s.warmup_until) && now.getTime() < Date.parse(s.warmup_until!);
}
