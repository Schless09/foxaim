/**
 * Shared artifact scrubbing for company names (identity keys + display merge fields).
 * Strips quotes, trademarks, brand-style TLD suffixes like `.ai` / `.io`,
 * YC batch tags, and former-name parentheticals like `(fmr. OldName)`.
 */

/** Common brand / startup TLD suffixes glued onto names (Edra.ai, Harden.run). */
const BRAND_TLD_SUFFIX =
  /\.(ai|io|co|app|dev|so|gg|run|tech|xyz|net|org|com|me|ly|to|tv|cc|info)\b/gi;

/** Trademark / IP symbols that should never appear in outbound copy or match keys. */
const TRADEMARK_SYMBOLS = /[®™©℗]/gu;

/** Leading/trailing quote-like wrappers (including curly quotes). */
const WRAPPER_QUOTES = /^[\s'"“”‘’«»]+|[\s'"“”‘’«»]+$/g;

/** LinkedIn-style accelerator tags: (YC W24), (YC P26). */
const YC_BATCH_PAREN = /\(\s*yc\s+[a-z]?\d{2}\s*\)/gi;

/**
 * Former-name / alias parentheticals from LinkedIn-style renames:
 * (fmr. Volley), (formerly Volley), (aka Volley), (a.k.a. Volley),
 * (ex. Volley), (prev. Volley), (previously Volley), (formerly known as Volley).
 */
const FORMER_NAME_PAREN =
  /\(\s*(?:fmr\.?|formerly(?:\s+known\s+as)?|a\.?\s*k\.?\s*a\.?|aka|ex\.?|prev\.?|previously)\b[^)]*\)/gi;

/**
 * Remove noisy artifacts before identity or display normalization.
 * Preserves internal apostrophes in words (e.g. "Lowe's").
 */
export function scrubCompanyNameArtifacts(raw: string): string {
  let value = String(raw ?? "").trim();
  if (!value) return "";

  // Peel wrapping quotes/spaces repeatedly ("'Edra.ai'" → Edra.ai).
  let previous = "";
  while (previous !== value) {
    previous = value;
    value = value.replace(WRAPPER_QUOTES, "").trim();
  }

  value = value.replace(TRADEMARK_SYMBOLS, "");
  value = value.replace(YC_BATCH_PAREN, "");
  value = value.replace(FORMER_NAME_PAREN, "");
  // Brand TLDs: "Edra.ai" → "Edra", "foo.io bar" → "foo bar".
  value = value.replace(BRAND_TLD_SUFFIX, "");
  // Collapse whitespace left by removals; keep internal punctuation for display path.
  value = value.replace(/\s+/g, " ").trim();
  return value;
}
