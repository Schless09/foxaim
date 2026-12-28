import "server-only";
/**
 * Minimal Atlas (recruitwithatlas.com) API client for the reply sync.
 * Docs: https://api.recruitwithatlas.com/api/v1/docs (spec at /api/v1/openapi.json).
 * Limits: 400 writes and 1,200 reads per minute per agency.
 */
import type { CampaignAudience } from "@/lib/campaigns/audience";
import { env } from "@/lib/env";

const BASE = "https://api.recruitwithatlas.com/api/v1";
const TIMEOUT_MS = 15_000;

export class AtlasError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "AtlasError";
  }
}

export type AtlasPersonInput = {
  firstName: string | null;
  lastName: string | null;
  linkedinUrl: string;
  email: string | null;
  title: string | null;
  company: string | null;
  headline: string | null;
};

type Fetch = typeof fetch;

export class AtlasClient {
  constructor(
    private readonly apiKey: string,
    /** The Atlas user people and notes are attributed to. */
    private readonly userEmail: string = "",
    private readonly fetcher: Fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; json: T }> {
    if (this.fetcher === fetch && env().UNIPILE_MODE === "mock") throw new AtlasError("Atlas calls are disabled in mock mode", null, false);
    let res: Response;
    try {
      res = await this.fetcher(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new AtlasError(`Atlas unreachable: ${(e as Error).message}`, null, true);
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: string; errors?: { formErrors?: string[]; fieldErrors?: Record<string, string[]> } };
    if (res.ok || okStatuses.includes(res.status)) return { status: res.status, json };
    const detail =
      json.error ??
      [...(json.errors?.formErrors ?? []), ...Object.entries(json.errors?.fieldErrors ?? {}).map(([f, m]) => `${f}: ${m.join(", ")}`)].join("; ");
    throw new AtlasError(`Atlas ${method} ${path.split("?")[0]} failed (${res.status})${detail ? `: ${detail}` : ""}`, res.status, res.status === 429 || res.status >= 500);
  }

  /** A read of Atlas's own API (`data` of the envelope). Path is under /api/v1. */
  async get<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
    const q = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
    const { json } = await this.call<{ data?: T }>("GET", `${path}${q ? `?${q}` : ""}`);
    return json.data as T;
  }

  /** Raw bytes from a signed download link (an Atlas file's /download url). */
  async download(url: string): Promise<Uint8Array> {
    let res: Response;
    try {
      res = await this.fetcher(url, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new AtlasError(`Atlas file download failed: ${(e as Error).message}`, null, true);
    }
    if (!res.ok) throw new AtlasError(`Atlas file download failed (${res.status})`, res.status, res.status >= 500);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Cheap authenticated read to validate the key. */
  async ping() {
    await this.call("GET", "/people?page=1&pageSize=1");
  }

  async lookupByLinkedin(linkedinUrl: string): Promise<string | null> {
    const { json } = await this.call<{ data: { exists: boolean; personId: string | null }[] }>("POST", "/people/lookup", { identities: [linkedinUrl] });
    return json.data?.[0]?.exists ? json.data[0].personId : null;
  }

  /** Finds the person by LinkedIn URL (or email), else creates them: a contact for business development, a candidate otherwise. */
  async findOrCreatePerson(p: AtlasPersonInput, audience: CampaignAudience): Promise<{ personId: string; created: boolean }> {
    const existing = await this.lookupByLinkedin(p.linkedinUrl);
    if (existing) return { personId: existing, created: false };
    const identities: { type: string; value: string; isPrimary?: boolean }[] = [{ type: "linkedin", value: p.linkedinUrl, isPrimary: true }];
    if (p.email) identities.push({ type: "email", value: p.email });
    const role = p.title ?? p.headline;
    const body = {
      addedByEmail: this.userEmail,
      identities,
      ...(p.firstName ? { firstName: p.firstName.slice(0, 80) } : {}),
      ...(p.lastName ? { lastName: p.lastName.slice(0, 80) } : {}),
      isContact: audience === "business_development",
      source: { system: "Foxaim" },
      ...(role || p.company ? { headline: { ...(role ? { role: role.slice(0, 255) } : {}), ...(p.company ? { company: p.company.slice(0, 255) } : {}) } } : {}),
    };
    const { status, json } = await this.call<{ data?: { personId: string }; personId?: string }>("POST", "/people", body, [409]);
    // 409: someone with this LinkedIn URL or email already exists (e.g. created a moment ago).
    const personId = status === 409 ? json.personId : json.data?.personId;
    if (!personId) throw new AtlasError("Atlas didn't return a person id", status, false);
    return { personId, created: status !== 409 };
  }

  /** Adds a note and returns its id. */
  async addNote(personId: string, note: string): Promise<string> {
    const { json } = await this.call<{ data?: { id?: string } }>("PUT", "/people/notes", { note: note.slice(0, 16_000), ownerEmail: this.userEmail, personId });
    return json.data?.id ?? personId;
  }

  /** The person's latest notes (up to 100). */
  async notesFor(personId: string): Promise<{ id: string; text: string }[]> {
    const { json } = await this.call<{ data?: { id: string; text: string | null }[] }>("POST", "/people/notes/lookup", { personIds: [personId] });
    return (json.data ?? []).map((n) => ({ id: n.id, text: n.text ?? "" }));
  }

  async addToList(listId: string, personId: string) {
    await this.call("POST", `/lists/${encodeURIComponent(listId)}/members`, { personIds: [personId] });
  }
}
