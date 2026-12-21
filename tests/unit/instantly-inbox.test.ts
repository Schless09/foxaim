import { describe, expect, it } from "vitest";
import { htmlToText, leadDisplayName, parseEmail, parseWebhook, replySubject, stripQuoted, threadIdFromUniboxUrl, webhookIdempotencyKey } from "@/lib/instantly/payload";
import { ccList, replyHtml, replyText, signatureToText } from "@/lib/instantly/format";
import { candidateIdFromResults, normalizeLinkedIn } from "@/lib/ashby/match";
import { SOFT_REJECT_DEFAULT, greetingName } from "@/lib/inbox/soft-reject";
import { alertBlocks, editModal, inboxActionBase, parseActionValue, parseEditSubmission, sendValue, INBOX_ACTIONS, type AlertView } from "@/lib/inbox/slack-blocks";
import { addedCandidateId, doverComments, doverJobIdFromLink, doverNote, pickCandidate, responseStageId, splitName } from "@/lib/dover/match";
import { toolJson } from "@/lib/dover/mcp";

const CONV = "0f8fad5b-d9cb-469f-a165-70867728950e";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("Instantly payloads", () => {
  it("parses a flat reply_received webhook", () => {
    const w = parseWebhook({
      event_type: "reply_received",
      workspace: "org-1",
      email_id: "e-1",
      email_account: "Andy@Recruitcha.com",
      lead_email: "Jane@Acme.com",
      firstName: "Jane",
      lastName: "Doe",
      campaign_id: "c-1",
      campaign_name: "Founders",
      reply_subject: "Re: Hello",
      reply_html: "<p>Sounds good!</p><div class=\"gmail_quote\">On Mon wrote: old</div>",
      unibox_url: "https://app.instantly.ai/app/unibox?thread_search=thread:abc123XYZ",
      linkedin: "linkedin.com/in/janedoe",
      timestamp: "2026-12-01T10:00:00Z",
    })!;
    expect(w.eventType).toBe("reply_received");
    expect(w.orgId).toBe("org-1");
    expect(w.mailbox).toBe("andy@recruitcha.com");
    expect(w.leadEmail).toBe("jane@acme.com");
    expect(w.threadId).toBe("abc123XYZ");
    expect(w.text).toBe("Sounds good!");
    expect(w.linkedinUrl).toBe("https://linkedin.com/in/janedoe");
    expect(webhookIdempotencyKey(w, "{}")).toBe("reply_received:e-1");
  });

  it("rejects a payload without an event type", () => {
    expect(parseWebhook({ event_type: "reply_received", linkedIn: "https://linkedin.com/in/rahul" })?.linkedinUrl).toBe("https://linkedin.com/in/rahul");
    expect(parseWebhook({ event_type: "reply_received", "LinkedIn Profile": "www.linkedin.com/in/x" })?.linkedinUrl).toBe("https://www.linkedin.com/in/x");
    expect(parseWebhook({ foo: 1 })).toBeNull();
    expect(parseWebhook("x")).toBeNull();
  });

  it("parses an email row and tells inbound from outbound", () => {
    const inbound = parseEmail({ id: "e1", thread_id: "t1", ue_type: 2, eaccount: "Box@x.com", from_address_email: "Lead@y.com", lead: "lead@y.com", body: { text: "Yes please\n\nOn Tue, Dec 1, 2026 Andy wrote:\n> hi" }, timestamp_email: "2026-12-01T00:00:00Z" })!;
    expect(inbound.fromLead).toBe(true);
    expect(inbound.mailbox).toBe("box@x.com");
    expect(inbound.text).toBe("Yes please");
    expect(inbound.senderLabel).toBe("lead@y.com");
    const outbound = parseEmail({ id: "e2", ue_type: 3, from_address_email: "Box@x.com", body: { html: "Hi<br>there" } })!;
    expect(outbound.fromLead).toBe(false);
    expect(outbound.mailbox).toBe("box@x.com");
    expect(outbound.text).toBe("Hi\nthere");
    expect(parseEmail({})).toBeNull();
  });

  it("strips quoted history and HTML", () => {
    expect(stripQuoted("Thanks\n-----Original Message-----\nFrom: a")).toBe("Thanks");
    expect(stripQuoted("Line\n> quoted\nNext")).toBe("Line\nNext");
    expect(htmlToText("<p>A &amp; B</p><blockquote>old</blockquote>")).toBe("A & B");
    expect(threadIdFromUniboxUrl(null)).toBeNull();
  });

  it("builds subjects and names", () => {
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(replySubject("RE: Hello")).toBe("RE: Hello");
    expect(leadDisplayName({ firstName: "Jane", lastName: "Doe" })).toBe("Jane Doe");
    expect(leadDisplayName({ leadEmail: "jane@acme.com" })).toContain("jane");
  });
});

describe("reply formatting", () => {
  it("turns text into paragraphs and appends the signature", () => {
    expect(replyHtml("Hi Jane,\n\nSee <this>", null)).toBe('<p style="margin:0 0 1em 0;">Hi Jane,</p><p style="margin:0 0 1em 0;">See &lt;this&gt;</p>');
    expect(replyHtml("Hi", "<p>Andy</p>")).toContain("<div style=\"margin:1em 0 0 0;\"><p>Andy</p></div>");
    expect(replyText("Hi", "<p>Andy<br>Recruitcha</p>")).toBe("Hi\n\nAndy\nRecruitcha");
    expect(signatureToText(null)).toBe("");
  });

  it("dedupes CC and drops the mailbox and the lead", () => {
    expect(ccList("AndyS@healthleap.ai, andys@healthleap.ai; box@x.com bad", ["box@x.com"])).toEqual(["andys@healthleap.ai"]);
    expect(ccList(null)).toEqual([]);
  });
});

describe("Ashby matching", () => {
  const rows = [
    { id: A, name: "Jane Doe", emailAddresses: [{ value: "jane@acme.com" }] },
    { id: B, name: "John Roe", socialLinks: [{ url: "https://www.linkedin.com/in/johnroe/" }] },
  ];
  it("matches by email, then LinkedIn, then a unique name", () => {
    expect(candidateIdFromResults(rows, { name: "X", email: "JANE@acme.com", linkedInUrl: null })).toBe(A);
    expect(candidateIdFromResults(rows, { name: "X", email: null, linkedInUrl: "linkedin.com/in/johnroe" })).toBe(B);
    expect(candidateIdFromResults(rows, { name: "john roe", email: null, linkedInUrl: null })).toBe(B);
    expect(candidateIdFromResults(rows, { name: "John Roe", email: "other@x.com", linkedInUrl: null })).toBeNull();
    expect(normalizeLinkedIn("https://uk.linkedin.com/in/Jane/?x=1")).toBe("linkedin.com/in/jane");
  });
});

describe("soft reject", () => {
  it("uses Wilbur's wording without em dashes", () => {
    for (const t of Object.values(SOFT_REJECT_DEFAULT)) expect(t).not.toContain("—");
    expect(greetingName("jane doe")).toBe("Jane");
    expect(greetingName("jane@acme.com")).toBe("there");
    expect(greetingName(null)).toBe("there");
  });
});

describe("Slack reply alert", () => {
  const view: AlertView = {
    conversationId: CONV,
    channel: "instantly",
    leadName: "Jane <Doe>",
    leadDetail: null,
    sender: "andy@recruitcha.com",
    campaignName: "Founders",
    intentLabel: "Interested",
    summary: null,
    latestReply: "Yes, let's talk",
    draft: { body: "Great, here's my link", subject: "Re: Hi", label: "Quick reply", stamp: "2026-12-01T00:00:00.1+00:00" },
    quickReplies: [{ id: A, name: "Calendar", isDefault: true }],
    aiAvailable: true,
    state: "open",
    url: "/unibox",
    testMode: true,
  };
  const actions = (blocks: unknown[]) => blocks.flatMap((b) => ((b as { type: string; elements?: { action_id?: string; value?: string; text?: { text: string } }[] }).type === "actions" ? (b as { elements: { action_id?: string; value?: string; text?: { text: string } }[] }).elements : []));

  it("offers send with the draft's version, quick replies and acknowledge", () => {
    const { text, blocks } = alertBlocks(view);
    expect(text).toContain("replied by email");
    expect(JSON.stringify(blocks)).toContain("Jane &lt;Doe&gt;");
    const els = actions(blocks);
    const send = els.find((e) => e.action_id === INBOX_ACTIONS.send)!;
    expect(send.text!.text).toBe("Send (test mode)");
    expect(parseActionValue(send.value)).toEqual({ conversationId: CONV, extra: view.draft!.stamp });
    expect(els.find((e) => inboxActionBase(e.action_id!) === INBOX_ACTIONS.template)!.value).toBe(`${CONV}:${A}`);
    expect(els.some((e) => e.action_id === INBOX_ACTIONS.acknowledge)).toBe(true);
  });

  it("gives every button its own action_id, or Slack rejects the message (invalid_blocks)", () => {
    const quickReplies = [1, 2, 3].map((n) => ({ id: `t${n}`, name: `Template ${n}`, isDefault: false }));
    const ids = actions(alertBlocks({ ...view, quickReplies }).blocks).map((e) => e.action_id!);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((a) => inboxActionBase(a) === INBOX_ACTIONS.template)).toEqual(["inbox_template:0", "inbox_template:1", "inbox_template:2"]);
    expect(inboxActionBase("inbox_send")).toBe("inbox_send");
  });

  it("links the lead's name to their LinkedIn profile when known", () => {
    const { blocks } = alertBlocks({ ...view, channel: "linkedin", profileUrl: "https://www.linkedin.com/in/jane" });
    expect(JSON.stringify(blocks)).toContain("*<https://www.linkedin.com/in/jane|Jane &lt;Doe&gt;>* replied on LinkedIn");
  });

  it("shows only the outcome once handled", () => {
    const { blocks } = alertBlocks({ ...view, state: "acknowledged", doneBy: "Andy" });
    expect(JSON.stringify(blocks)).toContain("Acknowledged");
    expect(actions(blocks).map((e) => e.action_id)).toEqual([INBOX_ACTIONS.open]);
  });

  it("round-trips the edit modal", () => {
    const m = editModal({ conversationId: CONV, leadName: "Jane", channel: "instantly", body: "Hi", subject: "Re: x", channelId: "C1", ts: "1.2" });
    const sub = parseEditSubmission({ private_metadata: m.private_metadata, state: { values: { body: { v: { value: " Hello " } }, subject: { v: { value: "Re: y" } } } } });
    expect(sub).toEqual({ conversationId: CONV, channelId: "C1", ts: "1.2", body: "Hello", subject: "Re: y" });
    expect(parseEditSubmission({ private_metadata: "nope" })).toBeNull();
    expect(sendValue(CONV, null)).toBe(CONV);
    expect(parseActionValue("not-a-uuid")).toBeNull();
  });
});

describe("Dover", () => {
  it("reads the job id from a Dover job link", () => {
    expect(doverJobIdFromLink("https://jobs.dover.com/procense/4584a937-4be3-40be-a41f-93abed3ab5f9")).toBe("4584a937-4be3-40be-a41f-93abed3ab5f9");
    expect(doverJobIdFromLink("https://careers.healthleap.ai")).toBeNull();
    expect(doverJobIdFromLink(null)).toBeNull();
  });

  it("splits names and falls back to the email", () => {
    expect(splitName("Mary Ann Smith")).toEqual({ first: "Mary", last: "Ann Smith" });
    expect(splitName("Cher")).toEqual({ first: "Cher", last: "-" });
    expect(splitName(null, "john.roe@x.com")).toEqual({ first: "john", last: "roe" });
  });

  it("keeps the comment under 5000 characters, newest messages kept", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ direction: (i % 2 ? "outbound" : "inbound") as "inbound" | "outbound", text: `message ${i} ${"x".repeat(300)}`, at: "2026-12-01T00:00:00Z" }));
    const c = doverComments({ campaign: "Procense AE", channel: "instantly", via: "nirat@procense.com", profileUrl: null, items });
    expect(c.length).toBeLessThanOrEqual(5000);
    expect(c).toContain("Campaign: Procense AE");
    expect(c).toContain("message 39");
    expect(c).not.toContain("message 0 ");
  });

  const JOB = "daccd58d-3763-4f51-9cec-63ae2bd9fb05";
  it("prefers the candidate on the campaign's job, with the same email", () => {
    const found = { candidates: [
      { id: "a", email: "jane@acme.com", job: { id: "other" } },
      { id: "b", email: "jane@acme.com", job: { id: JOB } },
      { id: "c", email: "someone@else.com", job: { id: JOB } },
    ] };
    expect(pickCandidate(found, { email: "jane@acme.com", jobId: JOB })?.id).toBe("b");
    expect(pickCandidate(found, { email: "jane@acme.com", jobId: "x" })?.id).toBe("a");
    expect(pickCandidate(found, { email: "nobody@x.com", jobId: JOB })).toBeNull();
    expect(pickCandidate(null, { email: null, jobId: null })).toBeNull();
  });

  it("starts new candidates in Responded, else the job's default stage", () => {
    const prep = { jobs: [
      { id: JOB, stages: [{ id: "s1", name: "New Lead" }, { id: "s3", name: "Responded" }], default_pipeline_stage_id: "s5" },
      { id: "j2", stages: [{ id: "t1", name: "New Lead" }], default_pipeline_stage_id: "t9" },
    ] };
    expect(responseStageId(prep, JOB)).toBe("s3");
    expect(responseStageId(prep, "j2")).toBe("t9");
    expect(responseStageId(prep, "missing")).toBeNull();
  });

  it("reads Dover tool results", () => {
    expect(addedCandidateId({ candidate_id: "x" })).toBe("x");
    expect(addedCandidateId({ candidate: { id: "y" } })).toBe("y");
    expect(addedCandidateId({ success: true })).toBeNull();
    expect(toolJson({ content: [{ type: "text", text: '{"candidates":[]}' }] })).toEqual({ candidates: [] });
    expect(toolJson({ structuredContent: { ok: 1 } })).toEqual({ ok: 1 });
    expect(toolJson({ content: [{ type: "text", text: "Note added" }] })).toEqual({ text: "Note added" });
    expect(() => toolJson({ isError: true, content: [{ type: "text", text: "Not allowed" }] })).toThrow("Not allowed");
  });

  it("formats one message as a note", () => {
    const n = doverNote({ direction: "inbound", channel: "linkedin", campaign: "Procense AE", via: "Nirat", at: "2026-12-08T10:15:00Z", text: "Sure, let's talk" });
    expect(n).toBe("**Reply received · LinkedIn**\nCampaign: Procense AE · Via: Nirat · 2026-12-08 10:15 UTC\n\nSure, let's talk");
    expect(n).not.toContain("\u2014");
  });
});
