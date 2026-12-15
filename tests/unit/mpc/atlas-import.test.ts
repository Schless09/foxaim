import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
const envState: Record<string, unknown> = { UNIPILE_MODE: "live" };
vi.mock("@/lib/env", () => ({ env: () => envState }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

const { AtlasClient } = await import("@/lib/atlas/client");
const { importAtlasForCandidate } = await import("@/lib/mpc/atlas-import");
const { atlasSummary } = await import("@/lib/mpc/interviews");

const WS = "11111111-1111-4111-8111-111111111111";
const PDF = readFileSync(path.resolve(import.meta.dirname, "../../fixtures/resume.pdf"));
const BASE = "https://api.recruitwithatlas.com/api/v1";

type Route = (url: URL) => unknown;
function atlas(routes: Record<string, Route | number>) {
  const seen: string[] = [];
  const fetcher = vi.fn(async (raw: string) => {
    const url = new URL(raw);
    seen.push(url.pathname.replace("/api/v1", "") + url.search);
    if (raw.startsWith("https://files.example.com/")) return new Response(PDF);
    const key = Object.keys(routes).find((k) => url.pathname === `/api/v1${k}`);
    if (!key) return Response.json({ error: "not found" }, { status: 404 });
    const r = routes[key];
    if (typeof r === "number") return Response.json({ error: "This key has not permission to read meetings" }, { status: r });
    return Response.json({ status: "ok", data: r(url) });
  });
  return { client: new AtlasClient("key", "me@agency.com", fetcher as unknown as typeof fetch), seen };
}

const PERSON = {
  id: "p1",
  firstName: "Jane",
  lastName: "Doe",
  headline: { role: "Senior Engineer", company: "Acme" },
  address: { city: "San Francisco", region: "CA", country: "US" },
  identities: [
    { type: "email", value: "jane@personal.com", isPrimary: true },
    { type: "linkedin", value: "linkedin.com/in/janedoe" },
  ],
  experience: [{ role: "Senior Engineer", companyName: "Acme", startDate: "2021-01-01" }],
};
const routes = (): Record<string, Route | number> => ({
  "/people/search": (u) => (u.searchParams.get("emails") === "jane@personal.com" ? [{ id: "p1", firstName: "Jane" }] : []),
  "/people/p1": () => PERSON,
  "/files": () => [{ id: "f1", type: "resume", filename: "Jane Doe.pdf", created_at: "2026-11-01T00:00:00Z" }, { id: "f2", type: "passport", filename: "p.pdf" }],
  "/files/f1/download": () => ({ url: "https://files.example.com/f1" }),
  "/meetings": () => [
    { id: "m1", name: "Screen", method: "video_call", startAt: "2026-12-10T17:05:00Z", hasTranscript: true }, // same call as Fathom
    { id: "m2", name: "Follow-up", method: "phone_call", startAt: "2026-12-12T15:00:00Z", hasAiNotes: true, hasTranscript: true },
    { id: "m3", name: "Client sync", counterparty: "contact", startAt: "2026-12-13T15:00:00Z", hasTranscript: true },
  ],
  "/meetings/m2/transcript": () => ({ segments: [{ speakerUserId: "u1", text: "Still looking?" }, { speakerPersonId: "p1", text: "Yes, remote only now." }] }),
  "/meetings/m2/note/ai": () => ({ sections: [{ subject: "Compensation", response: "Wants 190k base" }] }),
  "/people/notes": () => [{ id: "n1", text: "Strong Go engineer, referred by Sam", createdAt: "2026-11-20T00:00:00Z" }],
});

describe("Atlas import for an MPC candidate", () => {
  beforeEach(() => {
    db = createFakeDb({
      mpc_candidates: [{ id: "c1", workspace_id: WS, full_name: "Jane Doe", primary_email: "jane@personal.com", emails: ["jane@personal.com"], atlas_person_id: null, linkedin_url: null, location_text: null, resume_text: null }],
      mpc_context_items: [{ id: "x", workspace_id: WS, candidate_id: "c1", kind: "transcript", source: "fathom", external_id: "9", content_text: "...", occurred_at: "2026-12-10T17:01:00Z" }],
    });
  });

  it("finds them by email and files the resume, new calls and notes, skipping the Fathom duplicate and client calls", async () => {
    const { client, seen } = atlas(routes());
    const r = await importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client });
    expect(r).toMatchObject({ atlasPersonId: "p1", resume: "file", calls: 1, skippedFathomDuplicates: 1, notes: 1, failures: [] });
    expect(seen).not.toContain("/meetings/m1/transcript");
    const c = db.tables.mpc_candidates[0];
    expect(c).toMatchObject({ atlas_person_id: "p1", linkedin_url: "https://www.linkedin.com/in/janedoe", resume_filename: "Jane Doe.pdf" });
    expect(c.location_text).toContain("San Francisco");
    expect(String(c.resume_text)).toContain("Senior Backend Engineer");
    const atlasItems = db.tables.mpc_context_items.filter((i) => i.source === "atlas");
    expect(atlasItems.map((i) => [i.kind, i.external_id])).toEqual([["transcript", "m2"], ["atlas_note", "notes"], ["resume", "f1"]]);
    const call = String(atlasItems[0].content_text);
    expect(call.indexOf("Wants 190k base")).toBeLessThan(call.indexOf("Jane Doe: Yes, remote only now."));
    expect(atlasSummary(r)).toBe("Atlas: added resume, 1 call, 1 note");
  });

  it("keeps a resume the recruiter uploaded, and falls back to Atlas work history with no file", async () => {
    db.tables.mpc_candidates[0].resume_text = "UPLOADED";
    db.tables.mpc_context_items.push({ id: "u", workspace_id: WS, candidate_id: "c1", kind: "resume", source: "manual", external_id: "upload:1", content_text: "UPLOADED" });
    const { client } = atlas(routes());
    expect((await importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client })).resume).toBe("kept");
    expect(db.tables.mpc_candidates[0].resume_text).toBe("UPLOADED");

    db.tables.mpc_candidates[0].resume_text = null;
    db.tables.mpc_context_items = db.tables.mpc_context_items.filter((i) => i.kind !== "resume");
    const noFile = atlas({ ...routes(), "/files": () => [] });
    expect((await importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client: noFile.client })).resume).toBe("atlas_profile");
    expect(db.tables.mpc_candidates[0]).toMatchObject({ resume_filename: "Atlas profile" });
    expect(String(db.tables.mpc_candidates[0].resume_text)).toContain("Senior Engineer at Acme");
  });

  it("uses a typed lookup when their email isn't in Atlas, and says clearly when nobody matches", async () => {
    db.tables.mpc_candidates[0].primary_email = "other@x.com";
    db.tables.mpc_candidates[0].emails = [];
    const { client } = atlas({ ...routes(), "/people/search": (u) => (u.searchParams.get("linkedinUrls") === "linkedin.com/in/janedoe" ? [{ id: "p1" }] : []) });
    await expect(importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client })).rejects.toThrow(/No Atlas person found for Jane Doe/);
    const r = await importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client, lookup: "https://www.linkedin.com/in/JaneDoe/" });
    expect(r.atlasPersonId).toBe("p1");
    expect(db.tables.mpc_candidates[0].emails).toEqual(["jane@personal.com"]);
  });

  it("explains a key without Meetings access, and refuses a person already linked elsewhere", async () => {
    const { client } = atlas({ ...routes(), "/meetings": 401 });
    await expect(importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client })).rejects.toThrow(/can't read calls \(Meetings\).*People, Files and Meetings/);
    db.tables.mpc_candidates.push({ id: "c2", workspace_id: WS, full_name: "Jane D (old)", atlas_person_id: "p1" });
    await expect(importAtlasForCandidate({ workspaceId: WS, candidateId: "c1", client: atlas(routes()).client })).rejects.toThrow(/already linked to Jane D \(old\)/);
  });
});
