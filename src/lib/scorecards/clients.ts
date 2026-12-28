/**
 * The clients a post-call scorecard can be written for. Each one keeps its own roles, verdicts,
 * people, channel and ATS key, so nothing about one client reaches another client's write-up.
 */
export type ScorecardVerdict = {
  id: string;
  /** Shown in the form and in the write-up's title. */
  label: string;
  /** Opens the Suggestion line; the model only adds the reasoning. */
  suggestion: string;
};

export type ScorecardClient = {
  id: string;
  name: string;
  /** Where Post sends the write-up. */
  channel: { id: string; name: string };
  ashbyKeyEnv: string;
  roles: string[];
  verdicts: ScorecardVerdict[];
  /** "@Name" in a write-up becomes a Slack mention. */
  people: Record<string, string>;
  whyHeading: string;
  /** What the writer needs to know about the client. */
  context: string;
};

const HEALTHLEAP: ScorecardClient = {
  id: "healthleap",
  name: "Healthleap",
  channel: { id: "C0C52TTNLJC", name: "healthleap-recruitcha" },
  ashbyKeyEnv: "HEALTHLEAP_ASHBY_API_KEY",
  roles: ["Full Stack Engineer", "Forward Deployed Engineer", "Senior Data Engineer", "Technical Product Manager", "VP, National Accounts", "Chief of Staff"],
  verdicts: [
    { id: "send_mike", label: "Send to Mike", suggestion: "Send to @Mike for system design." },
    { id: "defer_mike", label: "Defer to Mike", suggestion: "Defer to @Mike." },
    { id: "defer_tamir", label: "Defer to Tamir", suggestion: "Defer to @Tamir." },
    { id: "defer_josiah", label: "Defer to Josiah", suggestion: "Defer to @Josiah." },
    { id: "send_sarah", label: "Send to Sarah", suggestion: "Send to @Sarah." },
    { id: "pass", label: "Pass", suggestion: "Pass." },
  ],
  people: { Mike: "U0BG0URP4H0", Tamir: "U0A0YMAHGCF", Sarah: "U0C0FM5NUQ2", Josiah: "U01EN75H4GZ" },
  whyHeading: "Why Healthleap",
  context: `Healthleap builds models on hospital patient data that tell clinicians which patients to see first, starting with malnutrition. The team is small and works from North Beach, San Francisco, at least 32 hours a week in the office. Engineering roles pay about $175K to $275K base plus equity. What matters: explaining a real technical problem and the decisions made, ownership, startup pace, and experience with messy or per-customer data.`,
};

export const SCORECARD_CLIENTS: ScorecardClient[] = [HEALTHLEAP];

export const scorecardClient = (id: string | null | undefined): ScorecardClient | null => SCORECARD_CLIENTS.find((c) => c.id === id) ?? null;
