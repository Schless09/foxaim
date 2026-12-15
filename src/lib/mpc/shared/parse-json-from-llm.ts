/**
 * LLMs often prepend markdown or wrap JSON in fences. Extract a single JSON object string.
 */
function extractBalancedObject(text: string, start: number): string | null {
  if (start < 0 || start >= text.length || text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === '"') {
        inString = false;
        continue;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function extractJsonObjectFromLlmText(raw: string): string {
  const trimmed = raw.trim();

  const tryParse = (s: string) => {
    JSON.parse(s);
    return s;
  };

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const inner = fence[1].trim();
    try {
      return tryParse(inner);
    } catch {
      /* fall through */
    }
  }

  const stripped = trimmed.replace(/^```json\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return tryParse(stripped);
  } catch {
    /* fall through */
  }

  const keyHints = ['"aimfox_copy"', '"instantly_body"', '"instantly_subject"'] as const;
  for (const key of keyHints) {
    const keyIdx = stripped.indexOf(key);
    if (keyIdx !== -1) {
      const open = stripped.lastIndexOf("{", keyIdx);
      if (open !== -1) {
        const obj = extractBalancedObject(stripped, open);
        if (obj) {
          try {
            return tryParse(obj);
          } catch {
            /* fall through */
          }
        }
      }
    }
  }

  const first = stripped.indexOf("{");
  if (first !== -1) {
    const balanced = extractBalancedObject(stripped, first);
    if (balanced) {
      try {
        return tryParse(balanced);
      } catch {
        /* fall through */
      }
    }
    const last = stripped.lastIndexOf("}");
    if (last > first) {
      const slice = stripped.slice(first, last + 1);
      try {
        return tryParse(slice);
      } catch {
        /* fall through */
      }
    }
  }

  throw new Error("Could not extract valid JSON object from model output");
}

export function parseJsonObjectFromLlmText(raw: string): Record<string, unknown> {
  return JSON.parse(extractJsonObjectFromLlmText(raw)) as Record<string, unknown>;
}
