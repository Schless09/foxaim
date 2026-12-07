/**
 * Centralized Unipile v2 API client.
 *
 * - Base URL: https://api.unipile.com/v2, auth header X-API-KEY (server only).
 * - Every request has a timeout.
 * - READ requests retry with exponential backoff on 429/5xx/network errors,
 *   honoring Retry-After.
 * - WRITE requests (anything that acts on LinkedIn) are NEVER retried here.
 *   Their failure outcome is classified ("not_sent" vs "unknown") so the
 *   sending engine can reconcile before trying again.
 */
import { UnipileError } from "./errors";
import type {
  Page,
  UnipileAccount,
  UnipileChat,
  UnipileEmailAttendee,
  UnipileEmailSender,
  UnipileEmailSent,
  UnipileMessage,
  UnipileRelation,
  UnipileRelationRequest,
  UnipileUserProfile,
} from "./types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type UnipileClientOptions = {
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  maxReadRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: (entry: Record<string, unknown>) => void;
};

export interface UnipileApi {
  createHostedAuthLink(args: HostedAuthArgs): Promise<{ link: string }>;
  getAccount(accountId: string): Promise<UnipileAccount>;
  /** Deletes the account from our Unipile application (ends its LinkedIn session there). */
  deleteAccount(accountId: string): Promise<void>;
  /** withExperience adds the experience section to the same call (no extra request). */
  getUserProfile(accountId: string, identifier: string, opts?: { withExperience?: boolean }): Promise<UnipileUserProfile>;
  sendInvitation(accountId: string, args: { userId: string; message?: string }): Promise<UnipileRelationRequest>;
  /** Withdraws an invitation this account sent (the id from sendInvitation / listSentInvitations). */
  cancelInvitation(accountId: string, invitationId: string): Promise<void>;
  visitProfile(accountId: string, notifyVisitToken: string): Promise<void>;
  startChat(accountId: string, args: { userId: string; text: string; inmail?: boolean }): Promise<{ chat_id: string; message_id: string | null }>;
  sendMessage(accountId: string, chatId: string, text: string): Promise<{ message_id: string | null }>;
  listChats(accountId: string, args?: { cursor?: string; limit?: number; after?: string }): Promise<Page<UnipileChat>>;
  getChat(accountId: string, chatId: string): Promise<UnipileChat>;
  /** The existing 1:1 chat(s) with a user, if any (GET /v2/{acc}/users/{user}/chat). */
  getUserChat(accountId: string, userId: string): Promise<{ data: { chat_id: string; inbox_id?: string | null; has_history?: boolean | null }[] }>;
  listMessages(accountId: string, chatId: string, args?: { cursor?: string; limit?: number; after?: string }): Promise<Page<UnipileMessage>>;
  listRelations(accountId: string, args?: { cursor?: string; limit?: number }): Promise<Page<UnipileRelation>>;
  listSentInvitations(accountId: string, args?: { offset?: number; limit?: number }): Promise<Page<UnipileRelationRequest>>;
  getInmailCredits(accountId: string): Promise<{ classic?: number; recruiter?: number; sales_navigator?: number }>;
  createWebhookEndpoint(args: { url: string; events: readonly string[]; description?: string }): Promise<{ id: string; secret?: string }>;
  sendEmail(accountId: string, args: SendEmailArgs): Promise<{ id: string | null; message_id: string | null }>;
  listEmailSenders(accountId: string): Promise<UnipileEmailSender[]>;
  getEmail(accountId: string, emailId: string): Promise<{ id: string; subject?: string | null; body_plain?: string | null }>;
}

export type HostedAuthArgs = {
  redirectUri: string;
  state: string;
  expiresOn: Date;
  reconnectAccountId?: string;
  /** Providers offered on the hosted page for a NEW account. Defaults to LinkedIn. */
  providers?: readonly string[];
};

export type SendEmailArgs = {
  to: UnipileEmailAttendee[];
  subject: string;
  plainText: string;
  html?: string;
  replyToProviderId?: string;
  customHeaders?: { name: string; value: string }[];
};

const enc = encodeURIComponent;

export class UnipileHttpClient implements UnipileApi {
  private readonly opts: Required<Omit<UnipileClientOptions, "logger">> & Pick<UnipileClientOptions, "logger">;

  constructor(opts: UnipileClientOptions) {
    this.opts = {
      fetch: (input, init) => fetch(input, init),
      timeoutMs: 20_000,
      maxReadRetries: 3,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...opts,
      baseUrl: opts.baseUrl.replace(/\/+$/, ""),
    };
  }

  // ---------------------------------------------------------------- transport
  private async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    const isRead = method === "GET";
    const url = new URL(this.opts.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));

    let attempt = 0;
    for (;;) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
      let res: Response;
      try {
        res = await this.opts.fetch(url.toString(), {
          method,
          headers: {
            "X-API-KEY": this.opts.apiKey,
            accept: "application/json",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        const aborted = e instanceof Error && e.name === "AbortError";
        const err = new UnipileError({
          status: 0,
          type: aborted ? "client/timeout" : "client/network_error",
          message: aborted ? `Unipile request timed out after ${this.opts.timeoutMs}ms` : `Network error calling Unipile: ${(e as Error)?.message}`,
        });
        this.log({ method, path, status: 0, ms: Date.now() - started, error: err.type });
        if (isRead && attempt < this.opts.maxReadRetries) {
          await this.opts.sleep(backoff(attempt++));
          continue;
        }
        throw err;
      }
      clearTimeout(timer);
      this.log({ method, path, status: res.status, ms: Date.now() - started });

      if (res.ok) {
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        return (text ? JSON.parse(text) : undefined) as T;
      }

      const err = await toError(res);
      if (isRead && err.isTransient && attempt < this.opts.maxReadRetries) {
        await this.opts.sleep(err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : backoff(attempt));
        attempt++;
        continue;
      }
      throw err;
    }
  }

  private log(entry: Record<string, unknown>) {
    this.opts.logger?.({ scope: "unipile", ...entry });
  }

  // ---------------------------------------------------------------- accounts
  createHostedAuthLink(args: HostedAuthArgs) {
    const base = { expires_on: args.expiresOn.toISOString(), redirect_uri: args.redirectUri, state: args.state };
    const body = args.reconnectAccountId
      ? { ...base, account_id: args.reconnectAccountId }
      : { ...base, providers: args.providers?.length ? [...args.providers] : ["linkedin"] };
    return this.request<{ object: string; link: string }>("POST", "/auth/link", body);
  }

  getAccount(accountId: string) {
    return this.request<UnipileAccount>("GET", `/accounts/${enc(accountId)}`);
  }

  async deleteAccount(accountId: string) {
    await this.request<unknown>("DELETE", `/accounts/${enc(accountId)}`);
  }

  // ---------------------------------------------------------------- users
  getUserProfile(accountId: string, identifier: string, opts: { withExperience?: boolean } = {}) {
    return this.request<UnipileUserProfile>("GET", `/${enc(accountId)}/users/${enc(identifier)}`, undefined, {
      variant: "linkedin_classic",
      with_sections: opts.withExperience ? "linkedin_experience" : undefined,
    });
  }

  sendInvitation(accountId: string, args: { userId: string; message?: string }) {
    return this.request<UnipileRelationRequest>("POST", `/${enc(accountId)}/users/me/relation-requests`, {
      user_id: args.userId,
      ...(args.message ? { message: args.message } : {}),
    });
  }

  /** POST /v2/{acc}/users/me/relation-requests/{id}/cancel. Only ever pass ids of SENT requests: on a received one it refuses it. */
  async cancelInvitation(accountId: string, invitationId: string) {
    await this.request<unknown>("POST", `/${enc(accountId)}/users/me/relation-requests/${enc(invitationId)}/cancel`);
  }

  async visitProfile(accountId: string, notifyVisitToken: string) {
    await this.request<unknown>("POST", `/${enc(accountId)}/users/visit-profile`, undefined, { token: notifyVisitToken });
  }

  listRelations(accountId: string, args: { cursor?: string; limit?: number } = {}) {
    return this.request<Page<UnipileRelation>>("GET", `/${enc(accountId)}/users/me/relations`, undefined, {
      cursor: args.cursor,
      limit: args.limit ?? 50,
    });
  }

  listSentInvitations(accountId: string, args: { offset?: number; limit?: number } = {}) {
    return this.request<Page<UnipileRelationRequest>>("GET", `/${enc(accountId)}/users/me/relation-requests`, undefined, {
      type: "sent",
      offset: args.offset ?? 0,
      limit: args.limit ?? 50,
    });
  }

  async getInmailCredits(accountId: string) {
    const r = await this.request<{ credits?: Record<string, number> }>("GET", `/${enc(accountId)}/linkedin/inmail-credits`);
    return r?.credits ?? {};
  }

  // ---------------------------------------------------------------- messaging
  async startChat(accountId: string, args: { userId: string; text: string; inmail?: boolean }) {
    const r = await this.request<{ chat_id: string; message_id: string | string[] | null }>("POST", `/${enc(accountId)}/chats/send`, {
      text: args.text,
      users_ids: args.userId,
      ...(args.inmail ? { specifics: { linkedin: { classic: { inmail: true } } } } : {}),
    });
    return { chat_id: r.chat_id, message_id: firstId(r.message_id) };
  }

  async sendMessage(accountId: string, chatId: string, text: string) {
    const r = await this.request<{ message_id: string | string[] | null }>("POST", `/${enc(accountId)}/chats/${enc(chatId)}/messages/send`, { text });
    return { message_id: firstId(r?.message_id ?? null) };
  }

  listChats(accountId: string, args: { cursor?: string; limit?: number; after?: string } = {}) {
    return this.request<Page<UnipileChat>>("GET", `/${enc(accountId)}/chats`, undefined, {
      cursor: args.cursor,
      limit: args.limit ?? 25,
      ...(args.cursor ? {} : { after: args.after }),
    });
  }

  getChat(accountId: string, chatId: string) {
    return this.request<UnipileChat>("GET", `/${enc(accountId)}/chats/${enc(chatId)}`);
  }

  getUserChat(accountId: string, userId: string) {
    return this.request<{ data: { chat_id: string; inbox_id?: string | null; has_history?: boolean | null }[] }>("GET", `/${enc(accountId)}/users/${enc(userId)}/chat`);
  }

  listMessages(accountId: string, chatId: string, args: { cursor?: string; limit?: number; after?: string } = {}) {
    // LinkedIn Classic: on subsequent pages send only cursor (+limit).
    return this.request<Page<UnipileMessage>>("GET", `/${enc(accountId)}/chats/${enc(chatId)}/messages`, undefined, {
      cursor: args.cursor,
      limit: args.limit ?? 30,
      ...(args.cursor ? {} : { after: args.after }),
    });
  }

  // ---------------------------------------------------------------- email
  /** POST /v2/{acc}/emails/send. Mutating: never retried (outcome classified like other sends). */
  async sendEmail(accountId: string, args: SendEmailArgs) {
    const r = await this.request<UnipileEmailSent>("POST", `/${enc(accountId)}/emails/send`, {
      to: args.to.map((a) => ({ email: a.email, ...(a.display_name ? { display_name: a.display_name } : {}) })),
      subject: args.subject,
      plain_text: args.plainText,
      ...(args.html ? { html: args.html } : {}),
      ...(args.replyToProviderId ? { reply_to_provider_id: args.replyToProviderId } : {}),
      ...(args.customHeaders?.length ? { custom_headers: args.customHeaders } : {}),
    });
    return { id: r?.id || null, message_id: r?.message_id ?? null };
  }

  async listEmailSenders(accountId: string) {
    const r = await this.request<{ data?: UnipileEmailSender[] }>("GET", `/${enc(accountId)}/email-senders`);
    return r?.data ?? [];
  }

  /** GET /v2/{acc}/emails/{id}: used transiently to classify a reply (the body is not stored). */
  getEmail(accountId: string, emailId: string) {
    return this.request<{ id: string; subject?: string | null; body_plain?: string | null }>("GET", `/${enc(accountId)}/emails/${enc(emailId)}`);
  }

  // ---------------------------------------------------------------- webhooks
  async createWebhookEndpoint(args: { url: string; events: readonly string[]; description?: string }) {
    const r = await this.request<{ id: string; secret?: string }>("POST", "/webhooks/endpoints/", {
      url: args.url,
      trigger_events: args.events,
      description: args.description ?? "foxaim",
    });
    return { id: r.id, secret: r.secret };
  }
}

function firstId(v: string | string[] | null | undefined): string | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export function backoff(attempt: number) {
  const base = Math.min(8000, 500 * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
}

async function toError(res: Response): Promise<UnipileError> {
  let body: { type?: string; title?: string; detail?: string } = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON error body */
  }
  const retryAfter = Number(res.headers.get("retry-after"));
  return new UnipileError({
    status: res.status,
    type: body.type ?? `http/${res.status}`,
    message: body.title ?? `Unipile request failed with ${res.status}`,
    detail: body.detail,
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
  });
}
