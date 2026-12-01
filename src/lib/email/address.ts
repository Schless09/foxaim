/** Email address helpers (pure, shared by the engine, sync and UI). */

// Pragmatic check: one @, no spaces, a dot in the domain. Not RFC 5322, on purpose.
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;

export function isValidEmail(value: string | null | undefined): boolean {
  return !!value && value.length <= 254 && EMAIL_RE.test(value.trim());
}

/** Trimmed + lowercased address, or null when it isn't a usable address. */
export function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  return isValidEmail(v) ? v : null;
}

/** Escapes LIKE/ILIKE wildcards so an address can be matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** First address from a Unipile attendee field (array or single object). */
export function firstAddress(v: unknown): string | null {
  const one = Array.isArray(v) ? v[0] : v;
  const email = (one as { email?: unknown } | null | undefined)?.email;
  return typeof email === "string" ? normalizeEmail(email) : null;
}
