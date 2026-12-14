import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { notifyWorkspace } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { getUnipile } from "@/lib/unipile";
import type { LinkedInAccount } from "@/lib/db/types";
import type { UnipileRelationRequest } from "@/lib/unipile/types";
import { crossedPendingCap, summarizePendingInvites, type PendingInviteSummary } from "@/lib/accounts/pending-invites";
import { queueStaleWithdrawals } from "./stale-withdrawals";

const PAGE = 100;
/** LinkedIn caps pending invitations well below this; it bounds the reads per refresh. */
const MAX_PAGES = 30;
/** Hours between reads of one account's pending invitations (plus up to 2h of jitter). */
export const PENDING_REFRESH_HOURS = 6;

/** Whether this account's pending count is due for a fresh read. */
export function pendingInvitesDue(account: Pick<LinkedInAccount, "pending_invites_checked_at">, now = Date.now(), jitter = Math.random()) {
  const last = account.pending_invites_checked_at ? Date.parse(account.pending_invites_checked_at) : 0;
  return now - last >= (PENDING_REFRESH_HOURS + jitter * 2) * 3600_000;
}

/**
 * Reads the account's sent invitations from LinkedIn (through Unipile), saves
 * the count, the stale count and the oldest date, and tells the managers once
 * when the account reaches its pending cap (new invitations then wait).
 * With auto-withdraw on, it then queues withdrawals of the oldest ones.
 */
export async function refreshPendingInvites(account: LinkedInAccount): Promise<PendingInviteSummary> {
  const unipile = getUnipile();
  const all: UnipileRelationRequest[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await unipile.listSentInvitations(account.unipile_account_id, { offset: page * PAGE, limit: PAGE });
    const rows = r.data ?? [];
    all.push(...rows);
    if (rows.length < PAGE) break;
  }
  const summary = summarizePendingInvites(all);
  const admin = createAdminClient();
  const { error } = await admin
    .from("linkedin_accounts")
    .update({ pending_invites_count: summary.count, pending_invites_stale: summary.stale, pending_invites_oldest_at: summary.oldestAt, pending_invites_checked_at: new Date().toISOString() })
    .eq("id", account.id);
  if (error) throw new Error(`pending invites save failed: ${error.message}`);

  const { data: s } = await admin.from("account_settings").select("max_pending_invites").eq("account_id", account.id).maybeSingle();
  const cap = (s?.max_pending_invites as number | undefined) ?? null;
  if (crossedPendingCap(account.pending_invites_count, summary.count, cap)) {
    const name = account.display_name ?? "A LinkedIn account";
    await notifyWorkspace(
      account.workspace_id,
      {
        kind: "pending_invite_limit",
        title: `${name} has ${summary.count} pending invitations`,
        body: `New connection requests from this account are on hold until it's under ${cap}. ${summary.stale} are older than two weeks: withdraw old ones on LinkedIn, or turn on "withdraw after" in campaign triggers.`,
        link: "/accounts",
      },
      "manager",
    ).catch((e) => logger.warn("pending_invites.notify_failed", { account: account.id, error: (e as Error).message }));
  }
  logger.info("pending_invites.refreshed", { account: account.id, ...summary, cap });
  // Never fails the read: the count above is what the send cap relies on.
  await queueStaleWithdrawals(account, all).catch((e) => logger.warn("stale_withdrawals.failed", { account: account.id, error: (e as Error).message }));
  return summary;
}
