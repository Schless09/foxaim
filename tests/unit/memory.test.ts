import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";

let db: FakeDb;
const extract = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/ai/memory-extractor", () => ({ extractFacts: extract }));
const { activeFacts, learnFromReply, renderMemory, retractFact, runMemoryBackfill } = await import("@/lib/people/memory");
const { toExtraction } = await vi.importActual<typeof import("@/lib/ai/memory-extractor")>("@/lib/ai/memory-extractor");
const { memoryBlock } = await import("@/lib/ai/recruiter-brain");

const at = "2026-12-08T10:00:00.000Z";
const fact = (o: Record<string, unknown>) => ({
  id: "f-old", person_id: "pe1", company_id: "co", kind: "job_search", statement: "Open to talk about senior roles", certainty: "confirmed", source: "reply", quote: null,
  workspace_id: "ws-recruitcha", observed_at: "2026-06-01T00:00:00.000Z", expires_at: "2027-06-01T00:00:00.000Z", status: "active", ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  db = createFakeDb({
    prospects: [
      { id: "p1", workspace_id: "ws-client", person_id: "pe1", first_name: "Aizhanyl", last_name: "K" },
      { id: "p2", workspace_id: "ws-client", person_id: null },
    ],
    people: [{ id: "pe1", company_id: "co" }],
    person_facts: [fact({})],
    reply_classifications: [{ id: "rc1", workspace_id: "ws-client", prospect_id: "p1", conversation_id: "conv1", channel: "linkedin", source_ref: "m1", summary: "Not looking", created_at: at, memory_at: null }],
    messages: [{ id: "msg1", conversation_id: "conv1", unipile_message_id: "m1", body: "Thanks! Not looking right now, I just got promoted. Maybe after my March 2027 vesting cliff." }],
  });
});

describe("relationship memory", () => {
  it("learns from a reply, retires what it contradicts, and marks the reply read", async () => {
    extract.mockResolvedValueOnce({
      facts: [
        { kind: "job_search", statement: "Not looking: just promoted", certainty: "confirmed", quote: "Not looking right now, I just got promoted", expiresOn: null },
        { kind: "timing", statement: "Might be open after their vesting cliff in March 2027", certainty: "inferred", quote: null, expiresOn: "2027-04-30" },
      ],
      retire: ["f-old"],
      model: "m",
    });
    const n = await learnFromReply({ workspaceId: "ws-client", prospectId: "p1", conversationId: "conv1", classificationId: "rc1", text: "Thanks! Not looking right now...", at, channel: "linkedin" });
    expect(n).toBe(2);
    expect(extract.mock.calls[0][0].known).toEqual([{ id: "f-old", kind: "job_search", statement: "Open to talk about senior roles", observed: "2026-06-01" }]);
    const added = db.tables.person_facts.filter((f) => f.id !== "f-old");
    expect(added).toHaveLength(2);
    expect(added[0]).toMatchObject({ person_id: "pe1", company_id: "co", workspace_id: "ws-client", source: "reply", certainty: "confirmed", expires_at: "2027-06-06T10:00:00.000Z" }); // 180 days
    expect(added[1]).toMatchObject({ expires_at: "2027-04-30T23:59:59.000Z" });
    expect(db.tables.person_facts[0]).toMatchObject({ status: "superseded", superseded_by: added[0].id });
    expect(db.tables.reply_classifications[0].memory_at).toBeTruthy();
  });

  it("leaves the reply unread when the model is down, so the backfill tries again", async () => {
    extract.mockResolvedValueOnce(null);
    expect(await learnFromReply({ workspaceId: "ws-client", prospectId: "p1", conversationId: null, classificationId: "rc1", text: "Not now", at, channel: "linkedin" })).toBeNull();
    expect(db.tables.reply_classifications[0].memory_at).toBeNull();
  });

  it("the backfill reads older replies from the stored message", async () => {
    extract.mockResolvedValueOnce({ facts: [], retire: [], model: "m" });
    expect(await runMemoryBackfill()).toEqual({ read: 1, facts: 0, failed: 0 });
    expect(extract.mock.calls[0][0].reply).toContain("vesting cliff");
    expect(db.tables.reply_classifications[0].memory_at).toBeTruthy();
  });

  it("drops expired facts, and only retracts facts learned in the same workspace", async () => {
    db.tables.person_facts.push(fact({ id: "f-exp", expires_at: "2026-01-01T00:00:00.000Z" }));
    expect((await activeFacts("p1", { now: new Date(at) })).map((f) => f.id)).toEqual(["f-old"]);
    expect(await activeFacts("p2")).toEqual([]);
    expect(await retractFact({ workspaceId: "ws-client", factId: "f-old", userId: "u" })).toBe(false);
    expect(await retractFact({ workspaceId: "ws-recruitcha", factId: "f-old", userId: "u" })).toBe(true);
  });

  it("RecruiterBrain reads it, with facts from other workspaces marked and kept from the message", () => {
    const text = renderMemory([fact({}) as never, fact({ id: "f2", workspace_id: "ws-client", certainty: "inferred", statement: "Prefers remote" }) as never], "ws-client");
    expect(text).toContain("- [job_search, they said, 2026-06-01, learned elsewhere] Open to talk about senior roles");
    expect(text).toContain("- [job_search, inferred, 2026-06-01] Prefers remote");
    const input = memoryBlock(text)!;
    expect(input).toContain("<memory>");
    expect(input).toContain("never mention them");
  });

  it("validates what the model returns", () => {
    const out = toExtraction(
      { facts: [{ kind: "timing", statement: "  ", certainty: "confirmed", quote: "x", expires_on: null }, { kind: "preference", statement: "Wants remote", certainty: "inferred", quote: "made up", expires_on: "soon" }], retire_ids: ["f-old", "not-a-known-id"] },
      { known: [{ id: "f-old", kind: "job_search", statement: "s", observed: "2026-06-01" }] },
      "m",
    );
    expect(out).toEqual({ facts: [{ kind: "preference", statement: "Wants remote", certainty: "inferred", quote: null, expiresOn: null }], retire: ["f-old"], model: "m" });
  });
});
