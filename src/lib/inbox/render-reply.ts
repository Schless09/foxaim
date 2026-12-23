/**
 * Fills a quick reply's variables (pure, tested). A missing value only ever
 * affects itself: the name still renders when the campaign has no job link.
 * A line that needs a missing {{job_link}} is left out, so nobody receives
 * "See the jd here:" with nothing after it.
 */
import { extractVariables, missingVariablesFor, renderMessage, type ProspectVariables } from "@/lib/personalization";
import { renderSpintax, seedFromString, seededRandom, validateSpintax } from "@/lib/spintax";

export function renderReply(template: string, vars: ProspectVariables, seed: string): { text: string; missingJobLink: boolean } {
  // Spintax first, so only the variables in the chosen option count.
  let text = validateSpintax(template).valid ? renderSpintax(template, seededRandom(seedFromString(seed))) : template;

  const missingJobLink = missingVariablesFor(text, vars).includes("job_link");
  if (missingJobLink) {
    const kept: string[] = [];
    for (const line of text.split("\n")) {
      if (!extractVariables(line).includes("job_link")) {
        kept.push(line);
        continue;
      }
      // The link on its own line: its label ("See the jd here:") goes too.
      if (/^\s*\{\{[^}]*\}\}\s*$/.test(line)) {
        let i = kept.length - 1;
        while (i >= 0 && !kept[i].trim()) i--;
        if (i >= 0 && kept[i].trim().endsWith(":")) kept.length = i;
      }
    }
    text = kept.join("\n");
  }

  const missing = new Set(missingVariablesFor(text, vars));
  text = text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, key: string) => (missing.has(key.toLowerCase()) ? (key.toLowerCase() === "first_name" ? "there" : "") : m));
  const r = renderMessage(text, vars, { seed });
  // Only malformed spintax gets here: still fill the variables, one by one.
  const out = r.ok ? r.text : text.replace(/\{\{[^}]*\}\}/g, (v) => { const one = renderMessage(v, vars); return one.ok && !one.text.includes("{{") ? one.text : ""; });
  return { text: out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), missingJobLink };
}
