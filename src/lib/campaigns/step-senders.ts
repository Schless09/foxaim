/**
 * Steps limited to some senders (pure, shared by the builder UI, server actions
 * and the engine).
 *
 * A trigger step can run for every sender (the default), only for some, or for
 * everyone except some. A lead's `current_step` still indexes every step of its
 * track; steps that don't apply to the lead's sender are skipped. So changing a
 * step's senders on a live campaign never makes anyone repeat a step, and a
 * skipped step's wait doesn't count: the next step's wait runs from the last
 * step the lead actually ran (or from the trigger, for the first one).
 */

export type SenderMode = "only" | "except";
export type SenderRule = { sender_mode?: SenderMode | null; sender_ids?: string[] | null };

/** Whether a step runs for a lead assigned to `sender` (null: no sender yet). */
export function stepRunsFor(step: SenderRule, sender: string | null | undefined): boolean {
  const ids = step.sender_ids ?? [];
  if (!step.sender_mode || ids.length === 0) return true;
  const listed = sender ? ids.includes(sender) : false;
  return step.sender_mode === "only" ? listed : !listed;
}

/** Index of the first step at or after `from` that runs for `sender`, or -1. */
export function nextStepIndex(list: SenderRule[], from: number, sender: string | null | undefined): number {
  for (let i = Math.max(0, from); i < list.length; i++) if (stepRunsFor(list[i], sender)) return i;
  return -1;
}

/** How many of a track's steps a lead of `sender` would run. */
export function countStepsFor(list: SenderRule[], sender: string | null | undefined): number {
  return list.filter((s) => stepRunsFor(s, sender)).length;
}

/**
 * Where a lead goes after finishing the step at `current`: the next step that
 * runs for its sender, or `done` with `current_step` past the end.
 */
export function advanceFor<T extends SenderRule>(list: T[], current: number, sender: string | null | undefined): { index: number; step: T | null } {
  const i = nextStepIndex(list, current + 1, sender);
  return i === -1 ? { index: list.length, step: null } : { index: i, step: list[i] };
}

/** Normalised rule for storage: no mode means no ids, duplicates removed. */
export function normalizeSenderRule(rule: SenderRule): { sender_mode: SenderMode | null; sender_ids: string[] } {
  const ids = [...new Set(rule.sender_ids ?? [])];
  return rule.sender_mode && ids.length ? { sender_mode: rule.sender_mode, sender_ids: ids } : { sender_mode: null, sender_ids: [] };
}

/** "Only Andy, Drew" / "All senders except Andy" for summaries. */
export function describeSenderRule(rule: SenderRule, nameOf: (id: string) => string): string | null {
  const ids = rule.sender_ids ?? [];
  if (!rule.sender_mode || !ids.length) return null;
  const names = ids.map(nameOf).join(", ");
  return rule.sender_mode === "only" ? `Only for ${names}` : `All senders except ${names}`;
}

/**
 * Senders who would run none of a track's steps (they'd enter the trigger and
 * finish straight away). Only meaningful when some step is limited.
 */
export function sendersWithoutSteps(list: SenderRule[], senders: string[]): string[] {
  if (!list.some((s) => s.sender_mode && (s.sender_ids ?? []).length)) return [];
  return senders.filter((id) => countStepsFor(list, id) === 0);
}
