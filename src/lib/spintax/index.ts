/**
 * Aimfox-style spintax engine.
 *
 *   {SPIN}Hi|Hey|Hello{ENDSPIN} {{first_name}},
 *
 * - Multiple independent SPIN blocks; one option is chosen per block.
 * - Whitespace and punctuation inside options are preserved verbatim.
 * - Options may be empty ("{SPIN}Hi|{ENDSPIN}" => "Hi" or "").
 * - Nested SPIN blocks are NOT part of the Aimfox syntax and are rejected.
 * - Markers are case-sensitive, matching Aimfox ({SPIN} / {ENDSPIN}).
 *
 * The parser never throws: malformed input is reported through `validate()`
 * and `render()` falls back to emitting malformed regions as literal text.
 */

export const SPIN_OPEN = "{SPIN}";
export const SPIN_CLOSE = "{ENDSPIN}";

export type SpintaxNode =
  | { type: "text"; value: string }
  | { type: "spin"; options: string[]; start: number };

export type SpintaxIssue = {
  code: "UNCLOSED_SPIN" | "UNEXPECTED_ENDSPIN" | "NESTED_SPIN" | "SINGLE_OPTION" | "EMPTY_BLOCK";
  message: string;
  index: number;
  severity: "error" | "warning";
};

export type ParseResult = { nodes: SpintaxNode[]; issues: SpintaxIssue[] };

export function parseSpintax(input: string): ParseResult {
  const nodes: SpintaxNode[] = [];
  const issues: SpintaxIssue[] = [];
  let i = 0;
  let text = "";

  const flushText = () => {
    if (text) {
      nodes.push({ type: "text", value: text });
      text = "";
    }
  };

  while (i < input.length) {
    if (input.startsWith(SPIN_OPEN, i)) {
      const bodyStart = i + SPIN_OPEN.length;
      const close = input.indexOf(SPIN_CLOSE, bodyStart);
      const nextOpen = input.indexOf(SPIN_OPEN, bodyStart);

      if (close === -1) {
        issues.push({
          code: "UNCLOSED_SPIN",
          message: `{SPIN} at position ${i} is never closed with {ENDSPIN}.`,
          index: i,
          severity: "error",
        });
        // Treat the marker as literal text and continue.
        text += SPIN_OPEN;
        i = bodyStart;
        continue;
      }
      if (nextOpen !== -1 && nextOpen < close) {
        issues.push({
          code: "NESTED_SPIN",
          message: `Nested {SPIN} blocks are not supported (position ${nextOpen}).`,
          index: nextOpen,
          severity: "error",
        });
        text += SPIN_OPEN;
        i = bodyStart;
        continue;
      }

      const body = input.slice(bodyStart, close);
      const options = body.split("|");
      if (body.length === 0) {
        issues.push({
          code: "EMPTY_BLOCK",
          message: `SPIN block at position ${i} is empty.`,
          index: i,
          severity: "warning",
        });
      } else if (options.length === 1) {
        issues.push({
          code: "SINGLE_OPTION",
          message: `SPIN block at position ${i} has only one option; add alternatives separated by "|".`,
          index: i,
          severity: "warning",
        });
      }
      flushText();
      nodes.push({ type: "spin", options, start: i });
      i = close + SPIN_CLOSE.length;
      continue;
    }

    if (input.startsWith(SPIN_CLOSE, i)) {
      issues.push({
        code: "UNEXPECTED_ENDSPIN",
        message: `{ENDSPIN} at position ${i} has no matching {SPIN}.`,
        index: i,
        severity: "error",
      });
      text += SPIN_CLOSE;
      i += SPIN_CLOSE.length;
      continue;
    }

    text += input[i];
    i += 1;
  }
  flushText();
  return { nodes, issues };
}

export function validateSpintax(input: string) {
  const { issues } = parseSpintax(input);
  return {
    valid: !issues.some((x) => x.severity === "error"),
    errors: issues.filter((x) => x.severity === "error"),
    warnings: issues.filter((x) => x.severity === "warning"),
  };
}

export type Random = () => number;

/** Mulberry32: tiny seeded PRNG so previews and tests are reproducible. */
export function seededRandom(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic seed from a string (e.g. "<campaign_prospect_id>:<step_id>"). */
export function seedFromString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function renderSpintax(input: string, random: Random = Math.random): string {
  const { nodes } = parseSpintax(input);
  let out = "";
  for (const n of nodes) {
    if (n.type === "text") out += n.value;
    else out += n.options[Math.min(n.options.length - 1, Math.floor(random() * n.options.length))];
  }
  return out;
}

/** Number of distinct combinations (capped to avoid overflow in the UI). */
export function countVariations(input: string, cap = 1_000_000): number {
  const { nodes } = parseSpintax(input);
  let total = 1;
  for (const n of nodes) {
    if (n.type === "spin") total = Math.min(cap, total * Math.max(1, new Set(n.options).size));
  }
  return total;
}

/** Up to `count` distinct sample renderings, for the variation preview. */
export function sampleVariations(input: string, count: number, seed = Date.now()): string[] {
  const random = seededRandom(seed);
  const max = Math.min(count, countVariations(input));
  const seen = new Set<string>();
  let attempts = 0;
  while (seen.size < max && attempts < count * 20) {
    seen.add(renderSpintax(input, random));
    attempts++;
  }
  return [...seen];
}
