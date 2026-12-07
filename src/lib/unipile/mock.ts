/**
 * In-memory Unipile implementation. Used when UNIPILE_MODE=mock (local dev,
 * staging without a Unipile key) and in automated tests. It never makes network
 * calls and never touches LinkedIn.
 */
import { UnipileError } from "./errors";
import type { HostedAuthArgs, SendEmailArgs, UnipileApi } from "./client";
import type { UnipileEmailSender, UnipileAccount, UnipileChat, UnipileMessage, UnipileRelation, UnipileRelationRequest, UnipileUserProfile, UnipileExperience } from "./types";

export type MockCall = { method: string; args: unknown[] };

export class MockUnipile implements UnipileApi {
  calls: MockCall[] = [];
  accounts = new Map<string, UnipileAccount>();
  invitations: UnipileRelationRequest[] = [];
  relations: UnipileRelation[] = [];
  /** Experience returned for an identifier when the section is requested. */
  experience = new Map<string, UnipileExperience[]>();
  chats = new Map<string, { accountId: string; userId: string; messages: UnipileMessage[] }>();
  emails: { id: string; accountId: string; args: SendEmailArgs }[] = [];
  /** Force the next call of a method to throw. */
  failures = new Map<string, UnipileError>();
  private seq = 0;

  constructor(private readonly appUrl = "http://localhost:3000") {}

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
    const f = this.failures.get(method);
    if (f) {
      this.failures.delete(method);
      throw f;
    }
  }

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}_mock_${Date.now().toString(36)}${this.seq}`;
  }

  async createHostedAuthLink(args: HostedAuthArgs) {
    this.record("createHostedAuthLink", args);
    const wantsEmail = Boolean(args.providers?.length) && !args.providers!.includes("linkedin");
    // Email mock accounts carry a marker in their id so getAccount() still knows
    // the provider after a dev-server reload wipes this in-memory instance.
    const accountId = args.reconnectAccountId ?? (wantsEmail ? this.id("acc").replace("acc_mock_", "acc_mock_email_") : this.id("acc"));
    const existing = this.accounts.get(accountId) ?? null;
    const fresh = existing ?? mockAccount(accountId);
    const provider = fresh.provider;
    this.accounts.set(accountId, fresh);
    // Simulates Unipile's redirect back to our callback with account_id + state.
    const url = new URL(args.redirectUri, this.appUrl);
    url.searchParams.set("account_id", accountId);
    url.searchParams.set("provider", provider);
    url.searchParams.set("state", args.state);
    return { link: url.toString() };
  }

  async getAccount(accountId: string): Promise<UnipileAccount> {
    this.record("getAccount", accountId);
    if (accountId.startsWith("acc_mock_") || this.accounts.has(accountId)) {
      return this.accounts.get(accountId) ?? mockAccount(accountId);
    }
    throw new UnipileError({ status: 404, type: "api/resource_not_found", message: "Account not found" });
  }

  async deleteAccount(accountId: string) {
    this.record("deleteAccount", accountId);
    this.accounts.delete(accountId);
  }

  async getUserProfile(accountId: string, identifier: string, opts: { withExperience?: boolean } = {}): Promise<UnipileUserProfile> {
    this.record("getUserProfile", accountId, identifier, opts);
    if (identifier === "me") {
      return { id: `ACoMe${accountId.slice(-6)}`, public_identifier: "mock-sender", display_name: "Mock Sender", first_name: "Mock", last_name: "Sender", profile_url: "https://www.linkedin.com/in/mock-sender" };
    }
    const connected = this.relations.some((r) => r.user.public_identifier === identifier || r.user.id === identifier);
    const pending = this.invitations.some((i) => i.user?.public_identifier === identifier || i.user?.id === identifier);
    const providerId = identifier.startsWith("ACo") ? identifier : `ACo${Buffer.from(identifier).toString("hex").slice(0, 24)}`;
    return {
      id: providerId,
      public_identifier: identifier.startsWith("ACo") ? null : identifier,
      display_name: identifier,
      profile_url: `https://www.linkedin.com/in/${identifier}`,
      specifics: {
        network_distance: connected ? "FIRST_DEGREE" : "SECOND_DEGREE",
        relation_request_status: pending ? "PENDING" : null,
        notify_visit_token: `visit_${providerId}`,
        can_send_inmail: true,
        ...(opts.withExperience ? { experience: this.experience.get(identifier) ?? [] } : {}),
      },
    };
  }

  async sendInvitation(accountId: string, args: { userId: string; message?: string }): Promise<UnipileRelationRequest> {
    this.record("sendInvitation", accountId, args);
    const inv: UnipileRelationRequest = {
      object: "RelationRequest",
      type: "sent",
      id: this.id("inv"),
      created_at: new Date().toISOString(),
      message: args.message ?? null,
      user: { id: args.userId },
    };
    this.invitations.push(inv);
    return inv;
  }

  async visitProfile(accountId: string, token: string) {
    this.record("visitProfile", accountId, token);
  }

  async startChat(accountId: string, args: { userId: string; text: string; inmail?: boolean }) {
    this.record("startChat", accountId, args);
    const existing = [...this.chats.entries()].find(([, c]) => c.accountId === accountId && c.userId === args.userId);
    const chatId = existing?.[0] ?? this.id("chat");
    const chat = existing?.[1] ?? { accountId, userId: args.userId, messages: [] };
    const msg: UnipileMessage = { id: this.id("msg"), chat_id: chatId, text: args.text, timestamp: new Date().toISOString(), is_sender: true };
    chat.messages.unshift(msg);
    this.chats.set(chatId, chat);
    return { chat_id: chatId, message_id: msg.id };
  }

  async sendMessage(accountId: string, chatId: string, text: string) {
    this.record("sendMessage", accountId, chatId, text);
    const chat = this.chats.get(chatId) ?? { accountId, userId: "unknown", messages: [] };
    const msg: UnipileMessage = { id: this.id("msg"), chat_id: chatId, text, timestamp: new Date().toISOString(), is_sender: true };
    chat.messages.unshift(msg);
    this.chats.set(chatId, chat);
    return { message_id: msg.id };
  }

  async listChats(accountId: string) {
    this.record("listChats", accountId);
    const data: UnipileChat[] = [...this.chats.entries()]
      .filter(([, c]) => c.accountId === accountId)
      .map(([id, c]) => ({ id, is_1to1: true, user_id: c.userId, last_message: c.messages[0], last_message_timestamp: c.messages[0]?.timestamp, unread_count: 0 }));
    return { data, next_cursor: null };
  }

  async getChat(accountId: string, chatId: string): Promise<UnipileChat> {
    this.record("getChat", accountId, chatId);
    const c = this.chats.get(chatId);
    if (!c) throw new UnipileError({ status: 404, type: "api/resource_not_found", message: "Chat not found" });
    return { id: chatId, is_1to1: true, user_id: c.userId };
  }

  async getUserChat(accountId: string, userId: string) {
    this.record("getUserChat", accountId, userId);
    const found = [...this.chats.entries()].filter(([, c]) => c.accountId === accountId && c.userId === userId);
    return { data: found.map(([id, c]) => ({ chat_id: id, has_history: c.messages.length > 0 })) };
  }

  async listMessages(accountId: string, chatId: string) {
    this.record("listMessages", accountId, chatId);
    return { data: this.chats.get(chatId)?.messages ?? [], next_cursor: null };
  }

  async listRelations(accountId: string) {
    this.record("listRelations", accountId);
    return { data: [...this.relations].reverse(), next_cursor: null };
  }

  async cancelInvitation(accountId: string, invitationId: string) {
    this.record("cancelInvitation", accountId, { invitationId });
    this.invitations = this.invitations.filter((i) => i.id !== invitationId);
  }

  async listSentInvitations(accountId: string) {
    this.record("listSentInvitations", accountId);
    return { data: this.invitations, next_cursor: null };
  }

  async getInmailCredits(accountId: string) {
    this.record("getInmailCredits", accountId);
    return { classic: 0 };
  }

  async sendEmail(accountId: string, args: SendEmailArgs) {
    this.record("sendEmail", accountId, args);
    const id = this.id("mail");
    this.emails.push({ id, accountId, args });
    return { id, message_id: `<${id}@mock.unipile>` };
  }

  async listEmailSenders(accountId: string): Promise<UnipileEmailSender[]> {
    this.record("listEmailSenders", accountId);
    const a = this.accounts.get(accountId);
    return [{ object: "EmailSender", email: a?.name && a.name.includes("@") ? a.name : "mock.sender@example.com", display_name: "Mock Sender", is_primary: true, verification_status: "verified" }];
  }

  /** Inbound emails the mock should return from getEmail (tests can seed it). */
  inbox = new Map<string, { subject?: string; body_plain?: string }>();

  async getEmail(accountId: string, emailId: string) {
    this.record("getEmail", accountId, emailId);
    const e = this.inbox.get(emailId);
    if (!e) throw new UnipileError({ status: 404, type: "api/resource_not_found", message: "Email not found" });
    return { id: emailId, ...e };
  }

  async createWebhookEndpoint(args: { url: string; events: readonly string[] }) {
    this.record("createWebhookEndpoint", args);
    return { id: this.id("we"), secret: "mock-webhook-secret" };
  }
}

function mockAccount(id: string): UnipileAccount {
  return id.startsWith("acc_mock_email_")
    ? { object: "Account", id, name: "mock.sender@example.com", status: "running", provider: "google" }
    : { object: "Account", id, name: "Mock LinkedIn User", status: "running", provider: "linkedin" };
}
