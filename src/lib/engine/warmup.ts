/**
 * Opt-in warm-up for newly connected LinkedIn accounts, switched on per account
 * in its Limits & schedule settings. Mirrors the database function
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

export const WARMUP_DAYS = 14;

/**
 * warmup_until after the warm-up switch is set: switching it on starts a fresh
 * two weeks unless a warm-up is already running, switching it off ends it.
 */
export function nextWarmupUntil(current: string | null, on: boolean, now: Date = new Date()): string | null {
  if (!on) return null;
  if (current && Date.parse(current) > now.getTime()) return current;
  return new Date(now.getTime() + WARMUP_DAYS * 86400_000).toISOString();
}
