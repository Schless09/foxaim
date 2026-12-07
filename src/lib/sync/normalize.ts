/** LinkedIn public identifiers are matched case-insensitively (prospects store them lowercased). */
export function normalizePublicIdentifier(v: string | null | undefined): string | null {
  if (!v) return null;
  let id = v.trim();
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep as is */
  }
  return id ? id.toLowerCase() : null;
}
