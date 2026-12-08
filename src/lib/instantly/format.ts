/**
 * Formats a plain-text reply for Instantly's reply API (pure, tested): HTML
 * paragraphs plus the mailbox signature, which the API does not add itself.
 */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export function signatureToText(signature: string | null | undefined): string {
  return (signature ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const looksLikeHtml = (s: string) => /<\s*\/?(p|br|div|span|a|strong|em|b|i|table|img)\b/i.test(s);

export function replyHtml(body: string, signature: string | null | undefined): string {
  const main = paragraphs(body)
    .map((p) => `<p style="margin:0 0 1em 0;">${esc(p).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const sig = (signature ?? "").trim();
  if (!sig) return main;
  return `${main}<div style="margin:1em 0 0 0;">${looksLikeHtml(sig) ? sig : esc(sig).replace(/\n/g, "<br/>")}</div>`;
}

export function replyText(body: string, signature: string | null | undefined): string {
  const t = body.replace(/\r\n?/g, "\n").trim();
  const sig = signatureToText(signature);
  return sig ? `${t}\n\n${sig}` : t;
}

/** Comma / space separated addresses, lowercased and deduplicated, without the sender itself. */
export function ccList(value: string | null | undefined, exclude: (string | null | undefined)[] = []): string[] {
  const skip = new Set(exclude.filter(Boolean).map((e) => e!.toLowerCase()));
  return [
    ...new Set(
      (value ?? "")
        .split(/[,;\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && !skip.has(s)),
    ),
  ];
}
