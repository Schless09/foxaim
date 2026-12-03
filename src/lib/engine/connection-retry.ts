/**
 * A message step can only go to a 1st-degree connection. When we already know
 * the prospect accepted (a webhook, inbox sync or relations sync said so) but
 * LinkedIn's profile still shows another network distance, LinkedIn is usually
 * just slow to update. Retry a few times before giving up on the prospect.
 *
 * Delays (minutes) before each retry; their count is the number of retries.
 */
export const CONNECTION_SYNC_RETRY_DELAYS_MINUTES = [60, 6 * 60] as const;

export const CONNECTION_SYNC_RETRY_NOTE = "Waiting for LinkedIn to show the new connection; will retry";

/**
 * Minutes to wait before trying the message again, or null to skip the prospect.
 * `attempt` is the job's attempt number for this execution (1 for the first try).
 */
export function connectionSyncRetryDelay(args: { attempt: number; knownConnected: boolean }): number | null {
  if (!args.knownConnected) return null; // never connected: retrying can't help
  const delay = CONNECTION_SYNC_RETRY_DELAYS_MINUTES[Math.max(0, args.attempt - 1)];
  return delay ?? null;
}
