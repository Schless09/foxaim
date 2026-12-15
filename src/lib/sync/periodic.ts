import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { AccountSettings, EmailAccount, LinkedInAccount } from "@/lib/db/types";
import { isWithinWindow } from "@/lib/engine/window";
import { refreshEmailAccountStatus } from "./email-accounts";
import { refreshAccountStatus } from "./accounts";
import { checkPendingInvitations, reconcileRelations } from "./connections";
import { pendingInvitesDue, refreshPendingInvites } from "./pending-invites";
import { reconcileInstantly } from "@/lib/instantly/inbox";

/**
 * Low-frequency reconciliation (cron, hourly). Unipile v2 does not cache
 * LinkedIn data, so every read hits LinkedIn through Unipile's rate limiter:
 * relation checks are spaced out to every ~3-5h per account, with jitter, run
 * only inside the account's sending hours, and the profile reads they make
 * count toward its daily action limit.
 */
/** Time the LinkedIn accounts get in one run; the rest of the run (mailboxes, cleanup, MpcBrain) needs the remainder of the cron's 300s. */
export const ACCOUNT_SYNC_BUDGET_MS = 180_000;

export async function runPeriodicSync({ deadline = Date.now() + ACCOUNT_SYNC_BUDGET_MS }: { deadline?: number } = {}) {
  const admin = createAdminClient();
  // Each account takes tens of seconds (several LinkedIn reads), so one run may not reach them all.
  // Least recently read first: an account cut off this hour goes first next hour.
  const { data: accounts } = await admin
    .from("linkedin_accounts")
    .select("*")
    .is("deleted_at", null)
    .neq("status", "removed")
    .order("pending_invites_checked_at", { ascending: true, nullsFirst: true });
  const summary = { accounts: 0, mailboxes: 0, newConnections: 0, profileChecks: 0, profileReads: 0, pendingInviteReads: 0, deferred: 0 };
  for (const a of (accounts ?? []) as LinkedInAccount[]) {
    if (Date.now() >= deadline) {
      summary.deferred++;
      continue;
    }
    summary.accounts++;
    await refreshAccountStatus(a);
    const { data: fresh } = await admin.from("linkedin_accounts").select("*").eq("id", a.id).single();
    const acc = fresh as LinkedInAccount;
    if (acc.status !== "running" || acc.is_locked) continue;
    const { data: ws } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", acc.workspace_id).single();
    if (ws?.test_mode) continue; // test mode never reads from LinkedIn
    // LinkedIn reads keep the account's sending hours: no lookups at night or
    // on days off, so background traffic looks like the person at work.
    const { data: settings } = await admin.from("account_settings").select("timezone, working_days, window_start, window_end").eq("account_id", acc.id).maybeSingle();
    if (!settings || !isWithinWindow(new Date(), settings as Pick<AccountSettings, "timezone" | "working_days" | "window_start" | "window_end">)) continue;
    // Pending invitations: every ~6-8h, so the Accounts page and the send cap stay current.
    if (pendingInvitesDue(acc)) {
      try {
        await refreshPendingInvites(acc);
        summary.pendingInviteReads++;
      } catch (e) {
        logger.warn("sync.pending_invites_failed", { account: acc.id, error: (e as Error).message });
      }
    }
    const last = acc.last_relations_sync_at ? Date.parse(acc.last_relations_sync_at) : 0;
    const spacing = (3 + Math.random() * 2) * 3600_000;
    if (Date.now() - last >= spacing) {
      try {
        const r = await reconcileRelations(acc);
        summary.newConnections += r.newCount;
        const p = await checkPendingInvitations(acc);
        summary.profileChecks += p.found;
        summary.profileReads += p.reads;
      } catch (e) {
        logger.warn("sync.account_failed", { account: acc.id, error: (e as Error).message });
        continue;
      }
    }
  }
  const { data: mailboxes } = await admin.from("email_accounts").select("*").is("deleted_at", null).neq("status", "removed");
  for (const m of (mailboxes ?? []) as EmailAccount[]) {
    summary.mailboxes++;
    await refreshEmailAccountStatus(m);
  }
  // Instantly replies arrive by webhook; this catches any delivery that never came (last 3 hours).
  const instantly = await reconcileInstantly(new Date(Date.now() - 3 * 3600_000).toISOString()).catch((e) => {
    logger.warn("sync.instantly_failed", { error: (e as Error).message });
    return null;
  });
  await cleanup();
  if (summary.deferred) logger.warn("sync.accounts_deferred", { deferred: summary.deferred, reason: "time budget reached; they go first next run" });
  logger.info("sync.periodic", { ...summary, instantly });
  return summary;
}

/** Retention: webhook payloads, expired auth sessions, old read notifications. */
async function cleanup() {
  const admin = createAdminClient();
  const { data: settings } = await admin.from("workspace_settings").select("workspace_id, webhook_retention_days");
  for (const s of settings ?? []) {
    const cutoff = new Date(Date.now() - (s.webhook_retention_days as number) * 86400_000).toISOString();
    await admin.from("webhook_events").delete().eq("workspace_id", s.workspace_id).lt("received_at", cutoff).in("status", ["processed", "ignored", "dead"]);
  }
  await admin.from("webhook_events").delete().is("workspace_id", null).lt("received_at", new Date(Date.now() - 3 * 86400_000).toISOString());
  await admin.from("instantly_events").delete().lt("created_at", new Date(Date.now() - 30 * 86400_000).toISOString()).neq("status", "pending");
  await admin.from("unipile_auth_sessions").delete().lt("expires_at", new Date(Date.now() - 86400_000).toISOString());
  await admin.from("notifications").delete().not("read_at", "is", null).lt("created_at", new Date(Date.now() - 60 * 86400_000).toISOString());
}
