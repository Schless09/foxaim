/**
 * A readable name for a prospect, for lists. Prospects imported as bare
 * LinkedIn URLs have no names until the executor reads their profile, so fall
 * back to what a teammate's connection list has, then to the profile URL slug
 * ("jane-doe-4b2a91" -> "Jane Doe").
 */
export function nameFromSlug(slug: string | null | undefined): string | null {
  if (!slug) return null;
  let s = slug;
  try {
    s = decodeURIComponent(slug);
  } catch {
    // keep as is
  }
  const parts = s.split(/[-_.]+/).filter(Boolean);
  // LinkedIn appends a random token (usually with digits) to common names.
  while (parts.length > 1 && /\d/.test(parts[parts.length - 1])) parts.pop();
  const words = parts.filter((p) => !/^\d+$/.test(p));
  if (!words.length) return null;
  return words.map((w) => w.charAt(0).toLocaleUpperCase() + w.slice(1)).join(" ");
}

export function prospectDisplayName(
  p: { first_name?: string | null; last_name?: string | null; public_identifier?: string | null },
  fromNetwork?: string | null,
): string {
  return [p.first_name, p.last_name].filter((x) => x?.trim()).join(" ").trim() || fromNetwork?.trim() || nameFromSlug(p.public_identifier) || "Unknown";
}
