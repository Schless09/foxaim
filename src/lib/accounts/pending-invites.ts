/**
 * Pending connection requests per LinkedIn account: the pure parts, shared by
 * the sync (src/lib/sync/pending-invites.ts) and the Accounts page.
 *
 * LinkedIn restricts accounts that pile up unanswered invitations. The app
 * reads each account's pending count every few hours, shows it on /accounts
 * and holds new connection requests once it reaches the account's cap
 * (account_settings.max_pending_invites, checked in the send gate).
 */

/** Invitations older than this count as stale (worth withdrawing). */
export const STALE_INVITE_DAYS = 14;
/** Default cap for new accounts (the column default in the migration). */
export const DEFAULT_MAX_PENDING_INVITES = 600;
/** At this share of the cap the account shows a warning. */
export const PENDING_WARN_RATIO = 0.8;

export type PendingInviteSummary = { count: number; stale: number; oldestAt: string | null };

/** Counts sent invitations, how many are stale, and the oldest one's date. */
export function summarizePendingInvites(invites: { type?: string; created_at?: string | null }[], now = new Date()): PendingInviteSummary {
  const staleBefore = now.getTime() - STALE_INVITE_DAYS * 86400_000;
  let count = 0;
  let stale = 0;
  let oldest: number | null = null;
  for (const i of invites) {
    if (i.type && i.type !== "sent") continue;
    count++;
    const at = i.created_at ? Date.parse(i.created_at) : NaN;
    if (!Number.isFinite(at)) continue;
    if (at < staleBefore) stale++;
    if (oldest === null || at < oldest) oldest = at;
  }
  return { count, stale, oldestAt: oldest === null ? null : new Date(oldest).toISOString() };
}

/** Auto-withdraw: the shortest age it can be set to, and the default when turned on. */
export const MIN_AUTO_WITHDRAW_DAYS = 14;
export const DEFAULT_AUTO_WITHDRAW_DAYS = 21;
export const DEFAULT_DAILY_WITHDRAW_LIMIT = 80;
/** Each day's withdrawal count varies by up to this share of the limit (80 a day: 65 to 95). */
export const WITHDRAW_JITTER_RATIO = 0.1875;

/**
 * Today's withdrawal limit for an account: the setting, moved up or down by up
 * to about 19% (80: plus or minus 15) so the daily count isn't a fixed number. The same all day (every
 * read that day agrees), different from one day to the next.
 */
export function dailyWithdrawTarget(limit: number, accountId: string, now = new Date()) {
  const spread = Math.round(limit * WITHDRAW_JITTER_RATIO);
  if (spread <= 0) return limit;
  const key = `${accountId}:${now.toISOString().slice(0, 10)}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  const offset = ((h >>> 0) % (2 * spread + 1)) - spread;
  return Math.max(1, limit + offset);
}

/** Sent invitations older than `days`, oldest first (the ones to withdraw first). */
export function pickStaleInvitations<T extends { id?: string | null; type?: string; created_at?: string | null }>(invites: T[], days: number, now = new Date()): (T & { id: string })[] {
  const before = now.getTime() - days * 86400_000;
  return invites
    .filter((i): i is T & { id: string } => !!i.id && (!i.type || i.type === "sent") && Number.isFinite(Date.parse(i.created_at ?? "")) && Date.parse(i.created_at!) < before)
    .sort((a, b) => Date.parse(a.created_at!) - Date.parse(b.created_at!));
}

/** How many more withdrawals may be queued: the daily limit less those queued or done in the last 24 hours. */
export function withdrawalBudget(dailyLimit: number, open: number, doneLast24h: number) {
  return Math.max(0, dailyLimit - open - doneLast24h);
}

export type PendingLevel ="unknown" | "ok" | "high" | "over";

/** Where an account stands against its cap. A cap of 0 means no cap. */
export function pendingInviteLevel(count: number | null | undefined, cap: number | null | undefined): PendingLevel {
  if (count === null || count === undefined) return "unknown";
  if (!cap || cap <= 0) return "ok";
  if (count >= cap) return "over";
  if (count >= Math.ceil(cap * PENDING_WARN_RATIO)) return "high";
  return "ok";
}

/** True when this read moved the account to its cap (so the team hears about it once, not every read). */
export function crossedPendingCap(before: number | null | undefined, after: number, cap: number | null | undefined) {
  if (!cap || cap <= 0) return false;
  return after >= cap && (before ?? 0) < cap;
}
