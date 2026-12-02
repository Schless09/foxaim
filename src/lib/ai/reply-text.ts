/** Pure helpers to prepare reply text for classification. */

const QUOTE_HEADER = /^(On .{3,200}wrote:|Le .{3,200}a écrit\s?:|Am .{3,200}schrieb .{0,100}:|-{2,}\s*Original Message\s*-{2,}|From:\s.+|Sent from my \w+)/im;

/**
 * Keeps only what the prospect wrote: drops quoted history ("> ..." lines and
 * everything after an "On ... wrote:" / "From:" header) and caps the length.
 */
export function stripQuotedReply(text: string, max = 4000): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (QUOTE_HEADER.test(line.trim())) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  const cleaned = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return (cleaned || text.trim()).slice(0, max);
}
