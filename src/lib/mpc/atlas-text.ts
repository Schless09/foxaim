/**
 * Pure helpers for Candidates → Import from Atlas: reading Atlas's own API shapes
 * (api.recruitwithatlas.com/api/v1) and turning calls and notes into the text the profile
 * build reads. Server calls live in atlas-import.ts. Ported from RecruitchaGTMSaaS (lib/mpc/atlasImportText.ts).
 */

export type AtlasIdentity = { type?: string | null; value?: string | null; isPrimary?: boolean | null };

export type AtlasPersonSummary = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  headlineRole?: string | null;
  headlineCompanyName?: string | null;
  identities?: AtlasIdentity[] | null;
};

export type AtlasExperience = {
  companyName?: string | null;
  role?: string | null;
  description?: string | null;
  startDate?: string | null;
  endDate?: string | null;
};

export type AtlasEducation = {
  institutionName?: string | null;
  degree?: string | null;
  fieldOfStudy?: string | null;
  startDate?: string | null;
  endDate?: string | null;
};

export type AtlasPerson = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  headline?: { role?: string | null; company?: string | null } | null;
  experience?: AtlasExperience[] | null;
  education?: AtlasEducation[] | null;
  address?: { formattedAddress?: string | null; city?: string | null; region?: string | null; country?: string | null } | null;
  identities?: AtlasIdentity[] | null;
};

export type AtlasFile = {
  id: string;
  type?: string | null;
  filename?: string | null;
  mime_type?: string | null;
  size?: number | null;
  created_at?: string | null;
};

export type AtlasMeeting = {
  id: string;
  name?: string | null;
  method?: string | null;
  status?: string | null;
  counterparty?: string | null;
  startAt?: string | null;
  createdAt?: string | null;
  deletedAt?: string | null;
  hasTranscript?: boolean | null;
  hasManualNote?: boolean | null;
  hasAiNotes?: boolean | null;
};

export type AtlasTranscriptSegment = {
  speaker?: string | null;
  speakerUserId?: string | null;
  speakerPersonId?: string | null;
  text?: string | null;
};

export type AtlasAiNoteSection = { subject?: string | null; response?: string | null };

export type AtlasNote = {
  id: string;
  text?: string | null;
  type?: string | null;
  createdAt?: string | null;
  deletedAt?: string | null;
};

/** One call with what we could read from it. */
export type AtlasCallContent = {
  id: string;
  title: string;
  at: string;
  method: string;
  transcript: string;
  aiNote: string;
  manualNote: string;
};

/** Profile extraction reads this much transcript text (candidateProfileServer.ts). */
export const ATLAS_TRANSCRIPT_BUDGET = 20_000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What the recruiter typed → the Atlas people/search query (email or LinkedIn URL). */
export function atlasLookupQuery(input: string): { emails: string } | { linkedinUrls: string } | null {
  const value = String(input || "").trim();
  if (!value) return null;
  if (EMAIL_RE.test(value)) return { emails: value.toLowerCase() };
  const match = value.match(/linkedin\.com\/in\/([^/?#\s]+)/i);
  if (match) return { linkedinUrls: `linkedin.com/in/${match[1]!.toLowerCase()}` };
  return null;
}

export function atlasPersonName(person: { firstName?: string | null; lastName?: string | null }): string {
  return [person.firstName, person.lastName].map((part) => String(part || "").trim()).filter(Boolean).join(" ");
}

function identityValues(identities: AtlasIdentity[] | null | undefined, type: string): string[] {
  const rows = (identities || []).filter((row) => String(row.type || "").toLowerCase() === type && row.value);
  rows.sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  return rows.map((row) => String(row.value).trim()).filter(Boolean);
}

export function atlasPersonEmail(identities: AtlasIdentity[] | null | undefined): string {
  return identityValues(identities, "email")[0]?.toLowerCase() || "";
}

export function atlasPersonLinkedin(identities: AtlasIdentity[] | null | undefined): string {
  return identityValues(identities, "linkedin")[0] || "";
}

export function atlasPersonLocation(person: AtlasPerson): string {
  const address = person.address;
  if (!address) return "";
  if (address.formattedAddress) return String(address.formattedAddress).trim();
  return [address.city, address.region, address.country]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(", ");
}

/** Newest resume, if any. */
export function pickAtlasResumeFile(files: AtlasFile[]): AtlasFile | null {
  const resumes = files.filter((file) => String(file.type || "").toLowerCase() === "resume" && file.id);
  resumes.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  return resumes[0] || null;
}

const SKIPPED_MEETING_STATUSES = new Set(["canceled", "no_answer", "failed", "draft", "scheduling"]);

/** Calls with the candidate that have something to read (transcript or notes). */
export function isAtlasCandidateCall(meeting: AtlasMeeting): boolean {
  if (meeting.deletedAt) return false;
  if (SKIPPED_MEETING_STATUSES.has(String(meeting.status || "").toLowerCase())) return false;
  const counterparty = String(meeting.counterparty || "").toLowerCase();
  if (counterparty === "contact" || counterparty === "internal") return false;
  return Boolean(meeting.hasTranscript || meeting.hasAiNotes || meeting.hasManualNote);
}

export function atlasMeetingAt(meeting: AtlasMeeting): string {
  return String(meeting.startAt || meeting.createdAt || "");
}

/** Newest first. */
export function sortAtlasMeetings(meetings: AtlasMeeting[]): AtlasMeeting[] {
  return [...meetings].sort((a, b) => atlasMeetingAt(b).localeCompare(atlasMeetingAt(a)));
}

/**
 * Speaker-labelled text. The candidate is whoever Atlas resolved to their person id; Atlas
 * users are the recruiter. Consecutive lines from one speaker are joined.
 */
export function formatAtlasTranscript(args: {
  segments: AtlasTranscriptSegment[];
  personId: string;
  candidateName: string;
}): string {
  const candidateLabel = args.candidateName.trim() || "Candidate";
  const lines: Array<{ speaker: string; text: string }> = [];
  for (const segment of args.segments) {
    const text = String(segment.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const speaker =
      segment.speakerPersonId && segment.speakerPersonId === args.personId
        ? candidateLabel
        : segment.speakerUserId
          ? "Recruiter"
          : String(segment.speaker || "").trim() || "Speaker";
    const last = lines[lines.length - 1];
    if (last && last.speaker === speaker) last.text = `${last.text} ${text}`;
    else lines.push({ speaker, text });
  }
  return lines.map((line) => `${line.speaker}: ${line.text}`).join("\n");
}

export function formatAtlasAiNote(sections: AtlasAiNoteSection[]): string {
  return sections
    .map((section) => {
      const subject = String(section.subject || "").trim();
      const response = String(section.response || "").trim();
      if (!response) return "";
      return subject ? `${subject}: ${response}` : response;
    })
    .filter(Boolean)
    .join("\n");
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function callHeading(call: AtlasCallContent): string {
  const method = call.method === "phone_call" ? "phone call" : call.method === "video_call" ? "video call" : "call";
  const when = dayLabel(call.at);
  const title = call.title.trim();
  return [`Atlas ${method}`, when, title && !/^untitled/i.test(title) ? title : ""].filter(Boolean).join(" · ");
}

/**
 * The transcript text for the profile build. Summaries and notes go first because extraction
 * only reads the first ATLAS_TRANSCRIPT_BUDGET characters and one long call can fill that;
 * full transcripts follow, newest first.
 */
export function buildAtlasCallsText(args: {
  calls: AtlasCallContent[];
  notes: AtlasNote[];
  extra?: string;
}): string {
  const calls = [...args.calls].sort((a, b) => b.at.localeCompare(a.at));
  const blocks: string[] = [];
  const extra = String(args.extra || "").trim();
  if (extra) blocks.push(`Recruiter notes\n${extra}`);
  for (const call of calls) {
    const summary = [call.aiNote, call.manualNote].map((text) => text.trim()).filter(Boolean).join("\n");
    if (summary) blocks.push(`${callHeading(call)} — summary\n${summary}`);
  }
  const notes = args.notes
    .filter((note) => !note.deletedAt && String(note.text || "").trim())
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .map((note) => {
      const when = dayLabel(String(note.createdAt || ""));
      const kind = note.type === "phone_call" ? "Call note" : "Note";
      return `${[kind, when].filter(Boolean).join(" · ")}: ${String(note.text).trim()}`;
    });
  if (notes.length) blocks.push(`Notes in Atlas\n${notes.join("\n")}`);
  for (const call of calls) {
    if (call.transcript.trim()) blocks.push(`${callHeading(call)} — transcript\n${call.transcript.trim()}`);
  }
  return blocks.join("\n\n---\n\n");
}

/** Newest date across calls and notes: when we last heard from them. */
export function atlasLastContactAt(calls: AtlasCallContent[], notes: AtlasNote[]): string {
  const dates = [...calls.map((call) => call.at), ...notes.map((note) => String(note.createdAt || ""))].filter(Boolean);
  return dates.sort().pop() || "";
}

function yearSpan(start?: string | null, end?: string | null): string {
  const year = (value?: string | null) => String(value || "").slice(0, 4);
  const from = year(start);
  const to = end ? year(end) : from ? "present" : "";
  return from ? `${from} – ${to}` : "";
}

/**
 * A resume-shaped text from their Atlas profile, for people with no CV file (often sourced
 * from LinkedIn). Empty when Atlas has no work history either.
 */
export function atlasProfileResumeText(person: AtlasPerson): string {
  const experience = (person.experience || []).filter((row) => String(row.role || row.companyName || "").trim());
  if (!experience.length) return "";
  return [atlasHeadlineText(person), "", "Experience", ...experienceLines(experience), ...educationLines(person)]
    .join("\n")
    .trim();
}

/** Name, headline and location: all we have for someone with no CV or work history. */
export function atlasHeadlineText(person: AtlasPerson): string {
  const lines: string[] = [];
  const name = atlasPersonName(person);
  const headline = [person.headline?.role, person.headline?.company].map((part) => String(part || "").trim()).filter(Boolean);
  if (name) lines.push(name);
  if (headline.length) lines.push(headline.join(" at "));
  const location = atlasPersonLocation(person);
  if (location) lines.push(location);
  return lines.join("\n").trim();
}

function experienceLines(experience: AtlasExperience[]): string[] {
  const lines: string[] = [];
  for (const row of experience) {
    const title = [row.role, row.companyName].map((part) => String(part || "").trim()).filter(Boolean).join(" at ");
    const span = yearSpan(row.startDate, row.endDate);
    lines.push(span ? `${title} (${span})` : title);
    const description = String(row.description || "").trim();
    if (description) lines.push(description);
  }
  return lines;
}

function educationLines(person: AtlasPerson): string[] {
  const education = (person.education || []).filter((row) => String(row.institutionName || "").trim());
  if (!education.length) return [];
  const lines = ["", "Education"];
  for (const row of education) {
    const study = [row.degree, row.fieldOfStudy].map((part) => String(part || "").trim()).filter(Boolean).join(", ");
    const span = yearSpan(row.startDate, row.endDate);
    lines.push([String(row.institutionName).trim(), study, span].filter(Boolean).join(" · "));
  }
  return lines;
}

