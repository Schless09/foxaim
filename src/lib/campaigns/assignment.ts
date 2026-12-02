/**
 * Prospect -> sender assignment. Pure function; the caller loads data and
 * persists results.
 *
 * Rules:
 *  - Only senders explicitly selected for the campaign are eligible.
 *  - Paused senders / unhealthy accounts are never assigned new prospects.
 *  - Round robin balances by CURRENT load, so adding prospects later keeps the
 *    distribution even. Ties break by remaining daily capacity, then id.
 *  - Already-assigned prospects are never silently moved.
 *  - A prospect who is already a 1st-degree connection of an eligible sender
 *    goes to that sender (warm DM beats a cold invite from someone else),
 *    the least loaded one if several are connected. Load still counts.
 *  - Among several connected senders, the workspace's primary sender wins.
 */

export type SenderInfo = {
  accountId: string;
  eligible: boolean;          // selected, not paused, account running
  currentLoad: number;        // prospects already assigned in this campaign (active statuses)
  dailyCapacity: number;      // configured daily ceiling for the primary action
};

export function roundRobinAssign(
  prospectIds: string[],
  senders: SenderInfo[],
  /** prospect id -> account ids already connected to that prospect */
  connectedTo: Map<string, string[]> = new Map(),
  /** Workspace primary sender: preferred over other connected senders. */
  primaryAccountId: string | null = null,
): Map<string, string> {
  const pool = senders
    .filter((s) => s.eligible && s.dailyCapacity > 0)
    .map((s) => ({ ...s, load: s.currentLoad }));
  const result = new Map<string, string>();
  if (pool.length === 0) return result;
  const byLoad = (a: (typeof pool)[number], b: (typeof pool)[number]) =>
    a.load / a.dailyCapacity - b.load / b.dailyCapacity ||
    a.load - b.load ||
    b.dailyCapacity - a.dailyCapacity ||
    a.accountId.localeCompare(b.accountId);
  const warm = prospectIds.filter((pid) => pool.some((s) => connectedTo.get(pid)?.includes(s.accountId)));
  const warmSet = new Set(warm);
  for (const pid of [...warm, ...prospectIds.filter((p) => !warmSet.has(p))]) {
    const connected = connectedTo.get(pid);
    const candidates = warmSet.has(pid) ? pool.filter((s) => connected!.includes(s.accountId)) : pool;
    const pick = (warmSet.has(pid) && candidates.find((s) => s.accountId === primaryAccountId)) || [...candidates].sort(byLoad)[0];
    result.set(pid, pick.accountId);
    pick.load += 1;
  }
  return result;
}

/** Estimated working days needed to process a campaign at configured limits. */
export function estimateWorkload(args: {
  prospects: number;
  stepsPerProspect: number;
  senders: { dailyActionCeiling: number; dailyInviteCeiling: number }[];
  hasConnectionStep: boolean;
}): { actions: number; days: number | null } {
  const actions = args.prospects * Math.max(1, args.stepsPerProspect);
  if (args.senders.length === 0) return { actions, days: null };
  const actionCap = args.senders.reduce((s, x) => s + x.dailyActionCeiling, 0);
  const inviteCap = args.senders.reduce((s, x) => s + x.dailyInviteCeiling, 0);
  if (actionCap <= 0) return { actions, days: null };
  let days = Math.ceil(actions / actionCap);
  if (args.hasConnectionStep) {
    if (inviteCap <= 0) return { actions, days: null };
    days = Math.max(days, Math.ceil(args.prospects / inviteCap));
  }
  return { actions, days };
}
