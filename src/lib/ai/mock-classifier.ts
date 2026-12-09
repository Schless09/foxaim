/**
 * Keyword-based stand-in for the Claude classifier, for local development and
 * tests without an API key. Deliberately simple; labelled model "mock".
 */
import type { ReplyIntent } from "@/lib/campaigns/intents";
import type { ReplyClassification } from "./reply-classifier";

const RULES: [ReplyIntent, RegExp][] = [
  ["unsubscribe", /\b(unsubscribe|remove me|stop (messaging|emailing|contacting)|do not contact|don'?t contact)\b/i],
  ["out_of_office", /\b(out of (the )?office|on (vacation|holiday|leave)|annual leave|auto-?reply|away until)\b/i],
  ["referral", /\b((talk|speak|reach out|connect) (to|with)|right person|better person|in charge of|cc'?ing|looping in)\b/i],
  ["interested", /\b(interested|sounds (good|great)|let'?s (talk|chat|connect|meet)|book a|set up a (call|meeting)|happy to (chat|talk)|demo)\b/i],
  ["not_now", /\b(not (right )?now|next (week|month|quarter|year)|later this|circle back|reach out (again )?(in|later)|bad timing)\b/i],
  ["not_interested", /\b(not interested|no thanks|no thank you|we('re| are) (all )?set|not a fit|pass on this)\b/i],
  ["question", /\?/],
];

export function mockClassify(reply: string, today: string): ReplyClassification {
  void today;
  const hit = RULES.find(([, re]) => re.test(reply));
  const intent = hit?.[0] ?? "other";
  const email = reply.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0] ?? null;
  return {
    intent,
    confidence: hit ? 0.5 : 0.2,
    summary: `Keyword match: ${intent.replace("_", " ")}.`,
    needs_reply: intent === "interested" || intent === "question" || intent === "referral",
    follow_up_on: null,
    referral: intent === "referral" ? { name: null, email, linkedin_url: reply.match(/https?:\/\/(www\.)?linkedin\.com\/in\/[\w-]+/i)?.[0] ?? null, title: null } : null,
    model: "mock",
  };
}
