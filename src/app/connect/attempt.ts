/** Browser-side memory of a share-link sign-in, so reopening the link warns instead of starting a duplicate. */
export type ConnectAttempt = { startedAt: number; doneAt?: number };

const PREFIX = "connect-attempt:";
/** Started attempts older than this are forgotten (hosted sign-in expires after 30 minutes). */
const STARTED_TTL_MS = 30 * 60_000;
const DONE_TTL_MS = 7 * 24 * 60 * 60_000;

export const connectAttemptKey = (token: string) => PREFIX + token.slice(0, 16);

export function readAttempt(token: string, now = Date.now()): ConnectAttempt | null {
  try {
    const raw = localStorage.getItem(connectAttemptKey(token));
    if (!raw) return null;
    const a = JSON.parse(raw) as ConnectAttempt;
    if (typeof a.startedAt !== "number") return null;
    const fresh = a.doneAt ? now - a.doneAt < DONE_TTL_MS : now - a.startedAt < STARTED_TTL_MS;
    return fresh ? a : null;
  } catch {
    return null;
  }
}

/** Marks every attempt started in this browser within the last 30 minutes as finished. */
export function markAttemptsDone(now = Date.now()) {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const a = JSON.parse(localStorage.getItem(key) ?? "null") as ConnectAttempt | null;
      if (a && !a.doneAt && now - a.startedAt < STARTED_TTL_MS) localStorage.setItem(key, JSON.stringify({ ...a, doneAt: now }));
    }
  } catch {
    /* storage blocked */
  }
}
