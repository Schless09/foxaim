import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  ATLAS_TRANSCRIPT_BUDGET,
  atlasLastContactAt,
  atlasLookupQuery,
  atlasPersonEmail,
  atlasPersonLinkedin,
  atlasProfileResumeText,
  buildAtlasCallsText,
  formatAtlasAiNote,
  formatAtlasTranscript,
  isAtlasCandidateCall,
  pickAtlasResumeFile,
  sortAtlasMeetings,
  type AtlasCallContent,
} from "@/lib/mpc/atlas-text";

const call = (overrides: Partial<AtlasCallContent>): AtlasCallContent => ({
  id: "m1",
  title: "",
  at: "2026-11-03T15:00:00Z",
  method: "phone_call",
  transcript: "",
  aiNote: "",
  manualNote: "",
  ...overrides,
});

describe("atlasLookupQuery", () => {
  it("reads an email or a LinkedIn URL, and nothing else", () => {
    assert.deepEqual(atlasLookupQuery(" Nikki@Example.com "), { emails: "nikki@example.com" });
    assert.deepEqual(atlasLookupQuery("https://www.linkedin.com/in/Nikki-Frazer/?utm=x"), {
      linkedinUrls: "linkedin.com/in/nikki-frazer",
    });
    assert.equal(atlasLookupQuery("Nikki Frazer"), null);
    assert.equal(atlasLookupQuery(""), null);
  });
});

describe("Atlas identities", () => {
  it("prefers the primary email and reads LinkedIn", () => {
    const identities = [
      { type: "email", value: "old@example.com", isPrimary: false },
      { type: "email", value: "Main@Example.com", isPrimary: true },
      { type: "linkedin", value: "linkedin.com/in/nikki" },
    ];
    assert.equal(atlasPersonEmail(identities), "main@example.com");
    assert.equal(atlasPersonLinkedin(identities), "linkedin.com/in/nikki");
    assert.equal(atlasPersonEmail([]), "");
  });
});

describe("pickAtlasResumeFile", () => {
  it("takes the newest resume and ignores other file types", () => {
    const picked = pickAtlasResumeFile([
      { id: "a", type: "resume", created_at: "2026-01-01T00:00:00Z" },
      { id: "b", type: "passport", created_at: "2026-12-01T00:00:00Z" },
      { id: "c", type: "resume", created_at: "2026-10-01T00:00:00Z" },
    ]);
    assert.equal(picked?.id, "c");
    assert.equal(pickAtlasResumeFile([{ id: "x", type: "other" }]), null);
  });
});

describe("isAtlasCandidateCall", () => {
  it("keeps calls with the candidate that have something to read", () => {
    assert.equal(isAtlasCandidateCall({ id: "1", counterparty: "candidate", status: "transcribed", hasTranscript: true }), true);
    assert.equal(isAtlasCandidateCall({ id: "2", counterparty: "unknown", status: "completed", hasAiNotes: true }), true);
  });

  it("skips client calls, internal calls, empty, cancelled and deleted ones", () => {
    assert.equal(isAtlasCandidateCall({ id: "1", counterparty: "contact", hasTranscript: true }), false);
    assert.equal(isAtlasCandidateCall({ id: "2", counterparty: "internal", hasTranscript: true }), false);
    assert.equal(isAtlasCandidateCall({ id: "3", counterparty: "candidate" }), false);
    assert.equal(isAtlasCandidateCall({ id: "4", counterparty: "candidate", status: "no_answer", hasManualNote: true }), false);
    assert.equal(
      isAtlasCandidateCall({ id: "5", counterparty: "candidate", hasTranscript: true, deletedAt: "2026-11-01" }),
      false
    );
  });

  it("orders calls newest first", () => {
    const sorted = sortAtlasMeetings([
      { id: "old", startAt: "2026-01-01T00:00:00Z" },
      { id: "new", startAt: "2026-11-01T00:00:00Z" },
      { id: "created-only", createdAt: "2026-06-01T00:00:00Z" },
    ]);
    assert.deepEqual(
      sorted.map((m) => m.id),
      ["new", "created-only", "old"]
    );
  });
});

describe("formatAtlasTranscript", () => {
  it("labels the candidate and recruiter, and joins one speaker's lines", () => {
    const text = formatAtlasTranscript({
      personId: "p1",
      candidateName: "Nikki",
      segments: [
        { speaker: "spk_0", speakerUserId: "u1", text: "What are you looking for?" },
        { speaker: "spk_1", speakerPersonId: "p1", text: "Series B to C," },
        { speaker: "spk_1", speakerPersonId: "p1", text: "remote first." },
        { speaker: "spk_2", text: "  " },
        { speaker: "Guest", text: "Hi all" },
      ],
    });
    assert.equal(
      text,
      ["Recruiter: What are you looking for?", "Nikki: Series B to C, remote first.", "Guest: Hi all"].join("\n")
    );
  });
});

describe("formatAtlasAiNote", () => {
  it("keeps answered sections", () => {
    assert.equal(
      formatAtlasAiNote([
        { subject: "Motivation", response: "Wants a bigger remit" },
        { subject: "Salary", response: "" },
        { subject: "", response: "Open to relocation" },
      ]),
      "Motivation: Wants a bigger remit\nOpen to relocation"
    );
  });
});

describe("buildAtlasCallsText", () => {
  it("puts summaries and notes before full transcripts so extraction sees them", () => {
    const longTranscript = "Nikki: ".concat("x".repeat(ATLAS_TRANSCRIPT_BUDGET));
    const text = buildAtlasCallsText({
      calls: [
        call({ id: "old", at: "2026-09-01T00:00:00Z", aiNote: "Wants Series B", transcript: "Nikki: older call" }),
        call({ id: "new", at: "2026-11-03T00:00:00Z", aiNote: "Now open to Series C", transcript: longTranscript }),
      ],
      notes: [
        { id: "n1", text: "Prefers remote", type: "phone_call", createdAt: "2026-10-01T00:00:00Z" },
        { id: "n2", text: "Deleted", createdAt: "2026-10-02T00:00:00Z", deletedAt: "2026-10-03T00:00:00Z" },
      ],
      extra: "Notice: 4 weeks",
    });
    const head = text.slice(0, ATLAS_TRANSCRIPT_BUDGET);
    for (const fact of ["Notice: 4 weeks", "Now open to Series C", "Wants Series B", "Prefers remote"]) {
      assert.ok(head.includes(fact), `${fact} should be inside the extraction budget`);
    }
    assert.ok(!text.includes("Deleted"));
    assert.ok(text.indexOf("Now open to Series C") < text.indexOf("Wants Series B"), "newest call first");
    assert.ok(text.indexOf("Prefers remote") < text.indexOf("— transcript"), "notes before transcripts");
    assert.ok(text.includes("Atlas phone call · 3 Nov 2026 — summary"));
  });

  it("is empty when Atlas has nothing to read", () => {
    assert.equal(buildAtlasCallsText({ calls: [call({})], notes: [] }), "");
  });
});

describe("atlasLastContactAt", () => {
  it("is the newest call or note", () => {
    assert.equal(
      atlasLastContactAt([call({ at: "2026-10-01T00:00:00Z" })], [{ id: "n", createdAt: "2026-11-05T00:00:00Z" }]),
      "2026-11-05T00:00:00Z"
    );
    assert.equal(atlasLastContactAt([], []), "");
  });
});

describe("atlasProfileResumeText", () => {
  it("writes their Atlas work history as a resume when there's no CV file", () => {
    const text = atlasProfileResumeText({
      id: "p1",
      firstName: "Nikki",
      lastName: "Reid",
      headline: { role: "VP Marketing", company: "Acme" },
      address: { city: "London", country: "UK" },
      experience: [
        { role: "VP Marketing", companyName: "Acme", startDate: "2022-03-01", endDate: null, description: "Led demand gen" },
        { role: "Head of Growth", companyName: "Beta", startDate: "2018-01-01", endDate: "2022-02-01" },
      ],
      education: [{ institutionName: "UCL", degree: "BSc", fieldOfStudy: "Economics", startDate: "2010", endDate: "2013" }],
    });
    assert.equal(
      text,
      [
        "Nikki Reid",
        "VP Marketing at Acme",
        "London, UK",
        "",
        "Experience",
        "VP Marketing at Acme (2022 – present)",
        "Led demand gen",
        "Head of Growth at Beta (2018 – 2022)",
        "",
        "Education",
        "UCL · BSc, Economics · 2010 – 2013",
      ].join("\n")
    );
  });

  it("is empty without any work history", () => {
    assert.equal(atlasProfileResumeText({ id: "p1", firstName: "Nikki", experience: [] }), "");
  });
});
