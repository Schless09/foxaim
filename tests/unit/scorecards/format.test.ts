import { describe, expect, it } from "vitest";
import { cardMessage, editModal, formModal, parseEdit, type ScorecardRow } from "@/lib/scorecards/blocks";
import { SCORECARD_CLIENTS, suggestionLine } from "@/lib/scorecards/clients";
import { buildBody, cleanLine, normalizeLinkedInInput, renderHtml, renderSlack, richTextBlock, scorecardAnswers, splitText, type WriteUp } from "@/lib/scorecards/format";
import { signFathomPayload, verifyFathomSignature } from "@/lib/fathom/webhook-signature";
import { timedTranscript } from "@/lib/scorecards/writer";

const client = SCORECARD_CLIENTS[0];
const w: WriteUp = {
  candidateName: "Jane <Doe>",
  linkedinUrl: "https://www.linkedin.com/in/jane",
  role: "Full Stack Engineer",
  verdictLabel: "Send to Mike",
  occurredAt: "2026-12-18T17:00:00Z",
  durationSeconds: 1210,
  shareUrl: "https://fathom.video/share/abc",
  atsUrl: "https://app.ashbyhq.com/c/1",
  atsName: "Ashby",
  source: "Agency & Co",
  body: "*Background*\n• *Now:* Builds R&D tools [4:04]\n\n*Suggestion*\n• Send to @Mike. Ask @Nobody <!channel>",
};

describe("write-up text", () => {
  it("renders the Slack post: title, links, moments and mentions, with everything else escaped", () => {
    expect(renderSlack(w, client)).toBe(
      "*<https://www.linkedin.com/in/jane|Jane &lt;Doe&gt;>: Full Stack Engineer (Send to Mike)*\n" +
        "Recruiter screen, Dec 18 (20 min): <https://fathom.video/share/abc|Fathom recording> | <https://app.ashbyhq.com/c/1|Ashby profile>\n" +
        "Source: Agency &amp; Co\n\n" +
        "*Background*\n• *Now:* Builds R&amp;D tools (<https://fathom.video/share/abc?timestamp=244|4:04>)\n\n" +
        "*Suggestion*\n• Send to <@U0BG0URP4H0>. Ask @Nobody &lt;!channel&gt;",
    );
  });

  it("turns the Slack post into rich text with real bullet lists", () => {
    const bold = { style: { bold: true } };
    expect(richTextBlock(renderSlack({ ...w, source: null }, client)).elements).toEqual([
      {
        type: "rich_text_section",
        elements: [
          { type: "link", url: "https://www.linkedin.com/in/jane", text: "Jane <Doe>", ...bold },
          { type: "text", text: ": Full Stack Engineer (Send to Mike)", ...bold },
          { type: "text", text: "\nRecruiter screen, Dec 18 (20 min): " },
          { type: "link", url: "https://fathom.video/share/abc", text: "Fathom recording" },
          { type: "text", text: " | " },
          { type: "link", url: "https://app.ashbyhq.com/c/1", text: "Ashby profile" },
          { type: "text", text: "\n\n" },
          { type: "text", text: "Background", ...bold },
          { type: "text", text: "\n" },
        ],
      },
      {
        type: "rich_text_list",
        style: "bullet",
        indent: 0,
        elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Now:", ...bold }, { type: "text", text: " Builds R&D tools (" }, { type: "link", url: "https://fathom.video/share/abc?timestamp=244", text: "4:04" }, { type: "text", text: ")" }] }],
      },
      { type: "rich_text_section", elements: [{ type: "text", text: "\n" }, { type: "text", text: "Suggestion", ...bold }, { type: "text", text: "\n" }] },
      {
        type: "rich_text_list",
        style: "bullet",
        indent: 0,
        elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Send to " }, { type: "user", user_id: "U0BG0URP4H0" }, { type: "text", text: ". Ask @Nobody <!channel>" }] }],
      },
    ]);
  });

  it("nests indented bullets, links bare URLs and keeps stray asterisks", () => {
    expect(richTextBlock("\u2022 One\n  \u25e6 Two\n\u2022 5 * 3 * 2, see https://x.co/a.").elements).toEqual([
      { type: "rich_text_list", style: "bullet", indent: 0, elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "One" }] }] },
      { type: "rich_text_list", style: "bullet", indent: 1, elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Two" }] }] },
      { type: "rich_text_list", style: "bullet", indent: 0, elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "5 * 3 * 2, see " }, { type: "link", url: "https://x.co/a" }, { type: "text", text: "." }] }] },
    ]);
  });

  it("renders the same text as HTML for the ATS, without Slack mentions", () => {
    const html = renderHtml(w);
    expect(html).toContain('<b><a href="https://www.linkedin.com/in/jane">Jane &lt;Doe&gt;</a>: Full Stack Engineer (Send to Mike)</b>');
    expect(html).toContain('(<a href="https://fathom.video/share/abc?timestamp=244">4:04</a>)');
    expect(html).toContain("<b>Background</b><br>");
    expect(html).toContain("Send to Mike.");
    expect(html).not.toContain("<!channel>");
  });

  it("fits the write-up into a Dover scorecard's three boxes as plain text", () => {
    const body = "*Background*\n• *Now:* Sells to plants [4:04]\n\n*Strongest signal*\n• Closed *big* deals\n\n*Concerns*\n• Short tenure\n\n*Suggestion*\n• Proceed to @Nirat.";
    expect(scorecardAnswers({ ...w, candidateName: "Jane", body })).toEqual({
      summary: "Jane: Full Stack Engineer (Send to Mike)\nRecruiter screen, Dec 18 (20 min): https://fathom.video/share/abc\n\nBackground\n- Now: Sells to plants (4:04)\n\nSuggestion\n- Proceed to Nirat.",
      strengths: "- Closed big deals",
      concerns: "- Short tenure",
    });
  });

  it("drops em dashes and moments that aren't in the transcript", () => {
    const moments = new Set([244]);
    expect(cleanLine("- Led a team \u2014 five people [4:04] and [9:99]", moments)).toBe("Led a team, five people [4:04] and");
    expect(cleanLine("$175K\u2013$200K base", moments)).toBe("$175K to $200K base");
    expect(cleanLine("5\u20137 years", moments)).toBe("5 to 7 years");
  });

  it("leaves out empty sections except comp", () => {
    const body = buildBody({ background: ["A"], strongest_signal: [], concerns: [], target_comp: [], work_auth: [], why: ["B"], suggestion_reason: "Strong." }, client, "Send to @Mike.", new Set());
    expect(body).toBe("*Background*\n• A\n\n*Target comp*\n• Not discussed\n\n*Why Healthleap*\n• B\n\n*Suggestion*\n• Send to @Mike. Strong.");
  });

  it("splits long text at line ends and joins back to the same text", () => {
    const text = Array.from({ length: 40 }, (_, i) => (i % 5 ? `line ${i} ${"x".repeat(i * 3)}` : "")).join("\n");
    const parts = splitText(text, 200);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.every((p) => p.length <= 200)).toBe(true);
    expect(parts.join("\n")).toBe(text);
    expect(splitText("y".repeat(450), 200).map((p) => p.length)).toEqual([200, 200, 50]);
  });

  it("reads LinkedIn profile links only", () => {
    expect(normalizeLinkedInInput("linkedin.com/in/jane-doe/?x=1")).toEqual({ ok: true, url: "https://www.linkedin.com/in/jane-doe" });
    expect(normalizeLinkedInInput("")).toEqual({ ok: true, url: null });
    expect(normalizeLinkedInInput("https://evil.com/linkedin.com/in/x")).toEqual({ ok: false });
  });

  it("numbers transcript lines with their moments", () => {
    const line = (timestamp: string, text: string) => ({ speaker: { display_name: "Jane", matched_calendar_invitee_email: null }, text, timestamp });
    const r = timedTranscript([line("00:04:04", "Hi"), line("01:02:03", "Bye"), line("bad", "x")]);
    expect(r.text).toBe("[4:04] Jane: Hi\n[1:02:03] Jane: Bye");
    expect([...r.moments]).toEqual([244, 3723]);
  });
});

const row = (over: Partial<ScorecardRow>): ScorecardRow => ({
  id: "5c9098ed-d7df-402f-85e0-f7a635c35c86", fathom_recording_id: 1, title: "Jane", occurred_at: w.occurredAt, duration_seconds: 1210, recorder_name: null, share_url: w.shareUrl,
  candidate_name: "Jane Doe", candidate_email: null, status: "draft", client: "healthleap", role: "Full Stack Engineer", verdict: "pass", rating: null, thoughts: "ok", linkedin_url: null, body: w.body, version: 2,
  error: null, ats_candidate_id: null, ats_url: null, ats_match: null, ats_source: null, ats_note_id: null, ats_note_url: null, ats_error: null, slack_channel: null, slack_ts: null, status_changed_at: w.occurredAt, last_reminded_at: null, ...over,
});

describe("clients", () => {
  it("only mention people they know, and complete every suggestion", () => {
    for (const c of SCORECARD_CLIENTS)
      for (const role of c.roles.length ? c.roles : [{ name: "Any" }])
        for (const v of c.verdicts) {
          const line = suggestionLine(v, role);
          expect(line).not.toMatch(/[{}]| {2}| \./);
          for (const [, who] of line.matchAll(/@(\w+)/g)) expect(c.people).toHaveProperty(who);
        }
  });
});

describe("Slack limits", () => {
  it("keeps blocks, options and inputs within what Slack accepts, and an edit gives the text back", () => {
    const body = Array.from({ length: 90 }, (_, i) => (i % 9 ? `• bullet ${i} [4:04] ${"word ".repeat(16).trim()}` : `*Section ${i}*`)).join("\n");
    const card = cardMessage(row({ body }));
    for (const b of card.blocks as { type: string; text?: { text: string }; elements?: { action_id: string }[] }[]) {
      if (b.type === "section") expect(b.text!.text.length).toBeLessThanOrEqual(3000);
      if (b.type === "actions") expect(new Set(b.elements!.map((e) => e.action_id)).size).toBe(b.elements!.length);
    }
    const modal = editModal(row({ body }));
    const inputs = modal.blocks.filter((b) => b.type === "input") as unknown as { block_id: string; element: { initial_value: string } }[];
    expect(inputs.length).toBeGreaterThan(1);
    const values = Object.fromEntries(inputs.map((i) => [i.block_id, { v: { value: i.element.initial_value } }]));
    expect(parseEdit({ private_metadata: modal.private_metadata, state: { values } })?.body).toBe(body);
    const form = formModal(row({}), client);
    expect(form.title.text.length).toBeLessThanOrEqual(24);
  });
});

describe("Fathom webhook signature", () => {
  const secret = `whsec_${Buffer.from("a-test-secret").toString("base64")}`;
  const base = { id: "msg_1", timestamp: "1000", rawBody: '{"a":1}', secret, nowSeconds: 1010 };
  const good = `v1,${signFathomPayload(secret, "msg_1", "1000", '{"a":1}')}`;
  it("accepts a valid signature among several, and refuses anything else", () => {
    expect(verifyFathomSignature({ ...base, signature: `v1,bm9wZQ== ${good}` })).toEqual({ ok: true });
    expect(verifyFathomSignature({ ...base, signature: good, rawBody: '{"a":2}' }).ok).toBe(false);
    expect(verifyFathomSignature({ ...base, signature: good, nowSeconds: 2000 })).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(verifyFathomSignature({ ...base, signature: null }).ok).toBe(false);
  });
});
