/** Working-window checks in an arbitrary IANA timezone (pure, testable). */

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function localParts(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    isoWeekday: WEEKDAY[parts.weekday],
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

export function timeToMinutes(t: string) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
}

export function isWithinWindow(
  now: Date,
  w: { timezone: string; working_days: number[]; window_start: string; window_end: string },
): boolean {
  let p;
  try {
    p = localParts(now, w.timezone);
  } catch {
    p = localParts(now, "UTC");
  }
  if (!w.working_days.includes(p.isoWeekday)) return false;
  return p.minutes >= timeToMinutes(w.window_start) && p.minutes < timeToMinutes(w.window_end);
}

export function isValidTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const COMMON_TIMEZONES = [
  "UTC", "Europe/London", "Europe/Paris", "Europe/Berlin", "Europe/Madrid", "Europe/Amsterdam", "Europe/Stockholm",
  "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Toronto", "America/Sao_Paulo",
  "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney",
];

/** YYYY-MM-DD for N days ago (UTC). */
export function daysAgoDate(n: number) {
  return new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
}
