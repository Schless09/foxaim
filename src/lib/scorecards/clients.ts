/**
 * The clients a post-call scorecard can be written for. Each one keeps its own roles, verdicts,
 * people, channels and ATS, so nothing about one client reaches another client's write-up.
 */
export type ScorecardVerdict = {
  id: string;
  /** Shown in the form and in the write-up's title. */
  label: string;
  /** Opens the Suggestion line; the model only adds the reasoning. {owner} and {next} come from the role. */
  suggestion: string;
};

export type ScorecardRole = {
  /** Shown in the form and in the write-up's title. */
  name: string;
  /** Where the client reads the write-up once it's approved. Without one, approving only saves to the ATS. */
  channel?: { id: string; name: string };
  /** Who decides on this role, as "@Name" from the client's people. */
  owner?: string;
  /** What a yes leads to. */
  next?: string;
  doverJobId?: string;
};

export type ScorecardAts = { kind: "ashby"; name: "Ashby"; keyEnv: string } | { kind: "dover"; name: "Dover"; workspaceId: string } | { kind: "atlas"; name: "Atlas"; workspaceId: string };

export type ScorecardClient = {
  id: string;
  name: string;
  ats: ScorecardAts;
  /** Empty: the recruiter types the role. */
  roles: ScorecardRole[];
  verdicts: ScorecardVerdict[];
  /** Ask for an overall rating from 1 to 4. */
  asksRating: boolean;
  /** "@Name" in a write-up becomes a Slack mention. */
  people: Record<string, string>;
  whyHeading: string;
  /** What the writer needs to know about the client. */
  context: string;
};

/** Every client's drafts go here, to be reviewed, edited and approved. */
export const BIOS_CHANNEL = { id: "C0D07USMLTZ", name: "candidate-bios", url: "https://recruitcha.slack.com/archives/C0D07USMLTZ" };

const HEALTHLEAP: ScorecardClient = {
  id: "healthleap",
  name: "Healthleap",
  ats: { kind: "ashby", name: "Ashby", keyEnv: "HEALTHLEAP_ASHBY_API_KEY" },
  roles: ["Full Stack Engineer", "Forward Deployed Engineer", "Senior Data Engineer", "Technical Product Manager", "VP, National Accounts", "Chief of Staff"].map((name) => ({ name, channel: { id: "C0C52TTNLJC", name: "healthleap-recruitcha" } })),
  asksRating: false,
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

const PROCENSE: ScorecardClient = {
  id: "procense",
  name: "Procense",
  // Dover is reached through the connection made in the Procense workspace's settings.
  ats: { kind: "dover", name: "Dover", workspaceId: "7ecadedb-2b21-4865-b793-db049f433a0d" },
  roles: [
    { name: "Founding AE", channel: { id: "C0CRU286TL0", name: "procense-ae-hiring" }, owner: "@Nirat", next: "to @Nirat", doverJobId: "daccd58d-3763-4f51-9cec-63ae2bd9fb05" },
    { name: "Sr. Full Stack Engineer", channel: { id: "C0CR3CABX60", name: "procense-swe-hiring" }, owner: "@Chris", next: "to @Chris for the hiring manager interview", doverJobId: "0a99223c-091f-489d-96af-eb954027b1c0" },
    { name: "Sr. Enterprise Implementation Consultant", channel: { id: "C0CQXMZ3CA2", name: "procense-impl-hiring" }, owner: "@Dan", next: "to @Dan for the hiring manager interview", doverJobId: "4584a937-4be3-40be-a41f-93abed3ab5f9" },
    { name: "Founding PM", channel: { id: "C0CRU28DC9E", name: "procense-pm-hiring" }, owner: "@Nirat", next: "to @Nirat", doverJobId: "e6b4f5c1-0064-43be-bde3-3dfbd863cd66" },
  ],
  asksRating: true,
  verdicts: [
    { id: "proceed", label: "Proceed", suggestion: "Proceed {next}." },
    { id: "fence", label: "On the fence", suggestion: "On the fence. {owner} to decide." },
    { id: "no", label: "Don't proceed", suggestion: "Don't proceed." },
  ],
  people: { Nirat: "U07RFD2QLQL", Dan: "U07S1S69GMN", Chris: "U0BEXDWF05A", Grant: "U09SUKHMMC7" },
  whyHeading: "Why Procense",
  context: `Procense sells AI software and plant sensors to process manufacturers (personal care, chemicals, food, pharma) that still run production and quality on paper. A team of about 8 in SoMa, San Francisco.
What matters for every role: wants time on the plant floor, respects regulated work, uses AI tools daily, has built something from nothing, and is in or will move to the Bay Area.
By role: Founding AE: 5+ years closing, sources own pipeline, $240K to $300K OTE, 3+ days in office, travel. Sr. Full Stack Engineer: 5 to 7 years, back end leaning, starts from the user problem, $150K to $200K base, 2 to 3 days in office. Sr. Enterprise Implementation Consultant: has run hardware plus software rollouts on site, $110K to $160K base, West Coast remote is possible, about 30% travel. Founding PM: 5+ years B2B SaaS, zero to one, has shipped AI or data features, $160K to $225K base, some travel.
Always cover: location and the in-office commitment (in background), comp, and work authorization. If work authorization never came up, put "Not confirmed on the call" in work_auth. If the in-office commitment never came up, say so in concerns.`,
};

/** Every other candidate. There's no client channel: the approved write-up stays in the bios channel. */
const RECRUITCHA: ScorecardClient = {
  id: "recruitcha",
  name: "Recruitcha",
  // Atlas is reached with the key saved in the Recruitcha workspace's settings.
  ats: { kind: "atlas", name: "Atlas", workspaceId: "f4926d15-6c89-4a78-abc2-64dce59800a9" },
  roles: [],
  asksRating: false,
  verdicts: [
    { id: "strong", label: "Strong", suggestion: "Strong. Worth putting in front of clients." },
    { id: "maybe", label: "Maybe", suggestion: "Maybe, for the right role." },
    { id: "pass", label: "Pass", suggestion: "Pass." },
  ],
  people: {},
  whyHeading: "What they're looking for",
  context: `Recruitcha is a recruiting agency. This candidate isn't tied to one client yet, so the write-up is for Recruitcha's own team, to decide where the candidate could go.
In why, put what the candidate wants next: role, company stage, location, remote or in office, timing, and other processes they're in. Don't name a client as the reason unless it came up on the call.`,
};

export const SCORECARD_CLIENTS: ScorecardClient[] = [HEALTHLEAP, PROCENSE, RECRUITCHA];

export const scorecardClient = (id: string | null | undefined): ScorecardClient | null => SCORECARD_CLIENTS.find((c) => c.id === id) ?? null;

export function scorecardRole(client: ScorecardClient, name: string | null | undefined): ScorecardRole | null {
  if (!client.roles.length) return name?.trim() ? { name: name.trim() } : null;
  return client.roles.find((r) => r.name === name) ?? null;
}

export function suggestionLine(verdict: ScorecardVerdict, role: ScorecardRole): string {
  return verdict.suggestion.replace("{next}", role.next ?? "").replace("{owner}", role.owner ?? "");
}
