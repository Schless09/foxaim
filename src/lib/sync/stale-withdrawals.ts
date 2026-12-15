import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { LinkedInAccount } from "@/lib/db/types";
import type { UnipileRelationRequest } from "@/lib/unipile/types";
import { dailyWithdrawTarget, pickStaleInvitations, withdrawalBudget } from "@/lib/accounts/pending-invites";

/** Queued withdrawals are spread over this many hours (about one sync interval). */
export const WITHDRAW_SPREAD_HOURS = 6;
/** Cancelled for these reasons, a withdrawal stays cancelled. */
const FINAL_CANCEL = ["account_removed", "tenant_mismatch"];

export const accountWithdrawKey = (accountId: string, invitationId: string) => `acct:${accountId}:withdraw:${invitationId}`;

/**
 * Queues withdrawals for the account's oldest pending invitations, whoever sent
 * them, when the account has auto-withdraw on (account_settings
 * .auto_withdraw_after_days). About daily_withdraw_limit in any 24 hours
 * (80: anywhere from 65 to 95 a day), counting ones still queued. Each is a 'withdraw_invite' job carrying the
 * LinkedIn invitation id, so it goes through the safety gate like any action.
 *
 * `invites` is the full list just read from LinkedIn (refreshPendingInvites).
 */
export async function queueStaleWithdrawals(account: LinkedInAccount, invites: UnipileRelationRequest[], now = new Date(), rand = Math.random): Promise<number> {
  const admin = createAdminClient();
  const { data: s } = await admin.from("account_settings").select("auto_withdraw_after_days, daily_withdraw_limit").eq("account_id", account.id).maybeSingle();
  const days = (s?.auto_withdraw_after_days as number | undefined) ?? 0;
  if (!days) return 0;
  const limit = (s?.daily_withdraw_limit as number | undefined) ?? 0;

  const base = () =>
    admin.from("sending_jobs").select("id", { count: "exact", head: true }).eq("account_id", account.id).eq("action", "withdraw_invite").is("campaign_prospect_id", null);
  const { count: open } = await base().in("status", ["scheduled", "executing"]);
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const { count: recent } = await base().eq("status", "succeeded").gte("completed_at", since);
  const budget = withdrawalBudget(dailyWithdrawTarget(limit, account.id, now), open ?? 0, recent ?? 0);
  if (budget <= 0) return 0;

  const stale = pickStaleInvitations(invites, days, now);
  const spreadMs = WITHDRAW_SPREAD_HOURS * 3600_000;
  let n = 0;
  // Invitations whose withdrawal already ran (or failed) are skipped; don't let them eat the whole read.
  for (let i = 0; i < stale.length && n < budget && i < budget * 5; i++) {
    const inv = stale[i];
    const at = new Date(now.getTime() + Math.floor(((n + rand()) / budget) * spreadMs)).toISOString();
    const key = accountWithdrawKey(account.id, inv.id);
    const { error } = await admin.from("sending_jobs").insert({
      workspace_id: account.workspace_id,
      account_id: account.id,
      action: "withdraw_invite",
      idempotency_key: key,
      invitation_id: inv.id,
      target_provider_id: inv.user?.id ?? null,
      scheduled_at: at,
    });
    if (!error) {
      n++;
      continue;
    }
    if (error.code !== "23505") {
      logger.warn("stale_withdrawals.queue_failed", { account: account.id, invitation: inv.id, error: error.message });
      continue;
    }
    // Queued before: a withdrawal cancelled by a pause or an outage goes back in the queue.
    const { data: revived } = await admin
      .from("sending_jobs")
      .update({ status: "scheduled", scheduled_at: at, last_error: null, completed_at: null })
      .eq("idempotency_key", key)
      .eq("status", "cancelled")
      .not("last_error", "in", `(${FINAL_CANCEL.join(",")})`)
      .select("id");
    if (revived?.length) n++;
  }
  if (n) logger.info("stale_withdrawals.queued", { account: account.id, count: n, olderThanDays: days, stale: stale.length });
  return n;
}
