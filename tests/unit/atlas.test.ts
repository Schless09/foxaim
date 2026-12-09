import { describe, expect, it, vi } from "vitest";
import { atlasNote, atlasReplyNote, backoffMinutes, MAX_ATTEMPTS, splitName } from "@/lib/atlas/format";

vi.mock("@/lib/env", () => ({ env: () => ({ APP_SECRET: "x".repeat(40), UNIPILE_MODE: "live" }) }));
const { AtlasClient, AtlasError } = await import("@/lib/atlas/client");
const { decryptSecret, encryptSecret, secretHint } = await import("@/lib/secrets");

type Call = { method: string; url: string; body: unknown; auth: string | null };
function fakeAtlas(responses: [number, unknown][]) {
  const calls: Call[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init?.headers).get("authorization") });
    const [status, json] = responses.shift() ?? [500, {}];
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const person = { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe", email: "jane@acme.com", title: "VP Engineering", company: "Acme", headline: null };

describe("Atlas client", () => {
  it("reuses a person Atlas already has, found by LinkedIn URL", async () => {
    const { calls, fetcher } = fakeAtlas([[200, { status: "ok", data: [{ type: "linkedin", value: person.linkedinUrl, exists: true, personId: "p-1" }] }]]);
    const c = new AtlasClient("key", "me@agency.com", fetcher);
    expect(await c.findOrCreatePerson(person, "recruiting")).toEqual({ personId: "p-1", created: false });
    expect(calls).toEqual([{ method: "POST", url: "https://api.recruitwithatlas.com/api/v1/people/lookup", body: { identities: [person.linkedinUrl] }, auth: "Bearer key" }]);
  });

  it("creates business development replies as contacts and recruiting replies as candidates", async () => {
    const notFound = [200, { status: "ok", data: [{ exists: false, personId: null }] }] as [number, unknown];
    const { calls, fetcher } = fakeAtlas([notFound, [201, { status: "ok", data: { personId: "p-2", created: true } }], notFound, [201, { status: "ok", data: { personId: "p-3" } }]]);
    const c = new AtlasClient("key", "me@agency.com", fetcher);
    expect(await c.findOrCreatePerson(person, "business_development")).toEqual({ personId: "p-2", created: true });
    expect(calls[1].body).toEqual({
      addedByEmail: "me@agency.com",
      identities: [{ type: "linkedin", value: person.linkedinUrl, isPrimary: true }, { type: "email", value: "jane@acme.com" }],
      firstName: "Jane",
      lastName: "Doe",
      isContact: true,
      source: { system: "Foxaim" },
      headline: { role: "VP Engineering", company: "Acme" },
    });
    await c.findOrCreatePerson({ ...person, email: null, title: null, company: null }, "recruiting");
    expect(calls[3].body).toMatchObject({ isContact: false, identities: [{ type: "linkedin" }] });
    expect(calls[3].body).not.toHaveProperty("headline");
  });

  it("treats a duplicate (409) as the existing person", async () => {
    const { fetcher } = fakeAtlas([[200, { data: [{ exists: false, personId: null }] }], [409, { status: "error", error: "dup", conflictType: "identity", personId: "p-9" }]]);
    expect(await new AtlasClient("key", "me@agency.com", fetcher).findOrCreatePerson(person, "recruiting")).toEqual({ personId: "p-9", created: false });
  });

  it("adds notes and list members with the documented shapes", async () => {
    const { calls, fetcher } = fakeAtlas([[201, {}], [200, {}]]);
    const c = new AtlasClient("key", "me@agency.com", fetcher);
    await c.addNote("p-1", "Hello");
    await c.addToList("list-1", "p-1");
    expect(calls.map((x) => [x.method, x.url.replace("https://api.recruitwithatlas.com/api/v1", ""), x.body])).toEqual([
      ["PUT", "/people/notes", { note: "Hello", ownerEmail: "me@agency.com", personId: "p-1" }],
      ["POST", "/lists/list-1/members", { personIds: ["p-1"] }],
    ]);
  });

  it("classifies errors: rate limits and outages retry, bad input and bad keys don't", async () => {
    const err = async (status: number, json: unknown) => {
      const { fetcher } = fakeAtlas([[status, json]]);
      return (await new AtlasClient("key", "me@agency.com", fetcher).addNote("p", "x").then(() => null, (e) => e)) as InstanceType<typeof AtlasError>;
    };
    expect(await err(429, { error: "Rate limit exceeded" })).toMatchObject({ status: 429, retryable: true });
    expect(await err(503, {})).toMatchObject({ status: 503, retryable: true });
    const unauthorized = await err(401, { status: "error", error: "Unauthorized" });
    expect(unauthorized).toMatchObject({ status: 401, retryable: false });
    expect(unauthorized.message).toMatch(/401.*Unauthorized/);
    const invalid = await err(422, { status: "error", errors: { formErrors: [], fieldErrors: { ownerEmail: ["User not found"] } } });
    expect(invalid.message).toMatch(/ownerEmail: User not found/);
  });
});

describe("Atlas note", () => {
  const base = { senderName: "Amy Junior", attendeeName: "Jane Doe", campaignName: "Q1 Engineers", audienceLabel: "Recruiting", link: "https://app.foxaim.com/unibox?c=1" };

  it("says who reached them and includes the conversation", () => {
    const note = atlasNote({
      ...base,
      messages: [
        { direction: "outbound", body: "Hi Jane, open to a chat?", sent_at: "2026-12-01T10:00:00Z" },
        { direction: "inbound", body: "Sure, tell me more", sent_at: "2026-12-02T09:00:00Z" },
      ],
    });
    expect(note).toBe(
      'Replied on LinkedIn to Amy Junior (campaign "Q1 Engineers", Recruiting). Synced from Foxaim.\n\n' +
        "2026-12-01 Amy Junior: Hi Jane, open to a chat?\n\n2026-12-02 Jane: Sure, tell me more\n\nConversation: https://app.foxaim.com/unibox?c=1",
    );
  });

  it("keeps the newest messages when the conversation is long", () => {
    const messages = Array.from({ length: 40 }, (_, i) => ({ direction: "inbound" as const, body: `message ${i} ${"x".repeat(200)}`, sent_at: "2026-12-01T00:00:00Z" }));
    const note = atlasNote({ ...base, messages });
    expect(note.length).toBeLessThanOrEqual(4000);
    expect(note).toContain("message 39");
    expect(note).not.toContain("message 0 ");
  });

  it("notes a later reply on its own, theirs or ours", () => {
    const reply = { channel: "linkedin" as const, senderName: "Amy Junior", attendeeName: "Jane Doe", campaignName: "Q1 Engineers", at: "2026-12-09T18:30:12.000Z", link: "https://app.foxaim.com/unibox?c=1" };
    expect(atlasReplyNote({ ...reply, direction: "inbound", text: "  Booked a time with Andrew \n" })).toBe(
      'Jane Doe replied on LinkedIn to Amy Junior (campaign "Q1 Engineers"), 2026-12-09 18:30 UTC. Synced from Foxaim.\n\nBooked a time with Andrew\n\nConversation: https://app.foxaim.com/unibox?c=1',
    );
    expect(atlasReplyNote({ ...reply, direction: "outbound", channel: "instantly", campaignName: null, link: null, text: "Great, see you then" })).toBe(
      "Amy Junior replied by email to Jane Doe, 2026-12-09 18:30 UTC. Synced from Foxaim.\n\nGreat, see you then",
    );
    const long = atlasReplyNote({ ...reply, direction: "inbound", text: "y".repeat(10_000) });
    expect(long.length).toBeLessThanOrEqual(4000);
    expect(long).toMatch(/…\n\nConversation: /);
  });

  it("backs off and splits names", () => {
    expect([1, 2, 3, 4, 5, 6].map(backoffMinutes)).toEqual([1, 5, 15, 60, 180, 720]);
    expect(MAX_ATTEMPTS).toBe(6);
    expect(splitName("  Mary Ann  Smith ")).toEqual({ first: "Mary", last: "Ann Smith" });
    expect(splitName("Cher")).toEqual({ first: "Cher", last: null });
  });
});

describe("stored secrets", () => {
  it("round-trips, never stores the plain key and detects tampering", () => {
    const stored = encryptSecret("atlas_live_secret_123", "atlas.api_key");
    expect(stored).not.toContain("atlas_live_secret_123");
    expect(decryptSecret(stored, "atlas.api_key")).toBe("atlas_live_secret_123");
    expect(() => decryptSecret(stored, "other.purpose")).toThrow();
    const [v, iv, tag, body] = stored.split(":");
    expect(() => decryptSecret([v, iv, tag, Buffer.from("garbage").toString("base64") + body].join(":"), "atlas.api_key")).toThrow();
    expect(secretHint("atlas_live_secret_123")).toBe("…_123");
  });
});
