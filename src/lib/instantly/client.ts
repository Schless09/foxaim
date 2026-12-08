import "server-only";
/**
 * Instantly API v2 client (only what the Unibox needs).
 *
 * Keys are read by environment variable NAME (any INSTANTLY*_API_KEY), so a
 * route or conversation stores the name, never the key. Instantly allows about
 * 20 requests a minute per workspace: calls are spaced per key and 429 / 5xx
 * are retried with backoff.
 */
import { logger } from "@/lib/logger";
import { parseEmail, type InstantlyEmail } from "./payload";
import { INSTANTLY_KEY_ENV_RE } from "./key-env";

export const INSTANTLY_API = "https://api.instantly.ai/api/v2";
export { INSTANTLY_KEY_ENV_RE };

/** The key stored in that environment variable, or null when the name is invalid or unset. */
export function instantlyKey(keyEnv: string | null | undefined): string | null {
  if (!keyEnv || !INSTANTLY_KEY_ENV_RE.test(keyEnv)) return null;
  const v = process.env[keyEnv]?.trim();
  return v ? v : null;
}

/** Names of the Instantly key variables set in this deployment (never their values). */
export function instantlyKeyEnvs(): string[] {
  return Object.keys(process.env)
    .filter((k) => INSTANTLY_KEY_ENV_RE.test(k) && process.env[k]?.trim())
    .sort();
}

export class InstantlyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const MIN_GAP_MS = 3_400; // about 18 calls a minute per key
const lastCall = new Map<string, Promise<void>>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function slot(keyEnv: string) {
  const prev = lastCall.get(keyEnv) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  lastCall.set(keyEnv, prev.then(() => next));
  await prev;
  setTimeout(release, MIN_GAP_MS);
}

/** One API call. `path` starts with "/". Throws InstantlyError on a non-2xx answer. */
export async function instantlyCall<T = unknown>(keyEnv: string, method: "GET" | "POST" | "DELETE" | "PATCH", path: string, body?: unknown): Promise<T> {
  const key = instantlyKey(keyEnv);
  if (!key) throw new InstantlyError(`${keyEnv} is not set`, 0);
  for (let attempt = 0; ; attempt++) {
    await slot(keyEnv);
    const res = await fetch(`${INSTANTLY_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if ([429, 502, 503, 504].includes(res.status) && attempt < 3) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 4_000 * (attempt + 1));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      logger.warn("instantly.call_failed", { keyEnv, path: path.split("?")[0], status: res.status });
      throw new InstantlyError(`Instantly ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new InstantlyError("Instantly returned invalid JSON", res.status);
    }
  }
}

type Page<T> = { items?: T[]; next_starting_after?: string | null };

/** The Instantly workspace (organization) id the key belongs to. */
export async function currentOrgId(keyEnv: string): Promise<string> {
  const w = await instantlyCall<{ id?: string; organization?: string }>(keyEnv, "GET", "/workspaces/current");
  const id = w?.id ?? w?.organization;
  if (!id) throw new InstantlyError("Instantly didn't return a workspace id", 0);
  return String(id);
}

/** Every mailbox (sending account) in the key's Instantly workspace, lowercased. */
export async function listMailboxes(keyEnv: string): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ limit: "100", ...(after ? { starting_after: after } : {}) });
    const page = await instantlyCall<Page<{ email?: string }>>(keyEnv, "GET", `/accounts?${q}`);
    for (const a of page.items ?? []) if (a.email) out.push(a.email.trim().toLowerCase());
    after = page.next_starting_after ?? undefined;
    if (!after || !page.items?.length) break;
  }
  return [...new Set(out)].sort();
}

/** Every email of one thread, oldest first. */
export async function fetchThread(keyEnv: string, threadId: string): Promise<InstantlyEmail[]> {
  const rows: unknown[] = [];
  let after: string | undefined;
  for (let i = 0; i < 4; i++) {
    const q = new URLSearchParams({ search: `thread:${threadId}`, sort_order: "asc", limit: "100", ...(after ? { starting_after: after } : {}) });
    const page = await instantlyCall<Page<unknown>>(keyEnv, "GET", `/emails?${q}`);
    rows.push(...(page.items ?? []));
    after = page.next_starting_after ?? undefined;
    if (!after || !page.items?.length) break;
  }
  return rows
    .map(parseEmail)
    .filter((e): e is InstantlyEmail => !!e && (!e.threadId || e.threadId === threadId))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** The latest received email of each thread since `sinceIso`, newest first (for backfill and reconciliation). */
export async function listRecentReplies(keyEnv: string, sinceIso: string, max = 300): Promise<InstantlyEmail[]> {
  const out: InstantlyEmail[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10 && out.length < max; i++) {
    const q = new URLSearchParams({ email_type: "received", latest_of_thread: "true", sort_order: "desc", limit: "100", ...(after ? { starting_after: after } : {}) });
    const page = await instantlyCall<Page<unknown>>(keyEnv, "GET", `/emails?${q}`);
    let old = false;
    for (const row of page.items ?? []) {
      const e = parseEmail(row);
      if (!e) continue;
      if (e.at < sinceIso) {
        old = true;
        continue;
      }
      out.push(e);
    }
    after = page.next_starting_after ?? undefined;
    if (old || !after || !page.items?.length) break;
  }
  return out.slice(0, max);
}

/** The mailbox's signature (HTML). The reply API doesn't expand {{accountSignature}}. */
export async function mailboxSignature(keyEnv: string, mailbox: string): Promise<string | null> {
  try {
    const a = await instantlyCall<{ signature?: string | null }>(keyEnv, "GET", `/accounts/${encodeURIComponent(mailbox)}`);
    return a?.signature?.trim() || null;
  } catch (e) {
    logger.warn("instantly.signature_failed", { mailbox, error: (e as Error).message });
    return null;
  }
}

/** Replies in a thread from `mailbox` (Instantly sends it). Returns the new email's id when Instantly gives one. */
export async function postReply(
  keyEnv: string,
  r: { mailbox: string; replyToEmailId: string; subject: string; text: string; html: string; cc: string[] },
): Promise<string | null> {
  const res = await instantlyCall<{ id?: string } | undefined>(keyEnv, "POST", "/emails/reply", {
    eaccount: r.mailbox,
    reply_to_uuid: r.replyToEmailId,
    subject: r.subject,
    body: { text: r.text, html: r.html },
    ...(r.cc.length ? { cc_address_email_list: r.cc.join(",") } : {}),
  });
  return res?.id ? String(res.id) : null;
}

export type InstantlyWebhook = { id: string; target_hook_url: string; event_type: string; campaign?: string | null; name?: string | null };

export async function listWebhooks(keyEnv: string): Promise<InstantlyWebhook[]> {
  const page = await instantlyCall<Page<InstantlyWebhook>>(keyEnv, "GET", "/webhooks?limit=100");
  return page.items ?? [];
}

export async function createWebhook(keyEnv: string, w: { url: string; eventType: string; name: string; secret: string }): Promise<InstantlyWebhook> {
  return instantlyCall<InstantlyWebhook>(keyEnv, "POST", "/webhooks", {
    target_hook_url: w.url,
    event_type: w.eventType,
    name: w.name,
    headers: { Authorization: `Bearer ${w.secret}` },
  });
}

export async function deleteWebhook(keyEnv: string, id: string): Promise<void> {
  await instantlyCall(keyEnv, "DELETE", `/webhooks/${encodeURIComponent(id)}`);
}
