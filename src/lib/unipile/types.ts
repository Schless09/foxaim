/**
 * Unipile API v2 types — only the fields this app uses. Verified against
 * https://developer.unipile.com/v2.0 (Dec 2026). Where docs were ambiguous the
 * fields are optional and code handles their absence.
 */

export type UnipileAccountStatus = "running" | "errored" | "disconnected" | "degraded" | "partial";

export type UnipileAccount = {
  object: "Account";
  id: string; // acc_...
  name?: string | null;
  status: UnipileAccountStatus;
  is_locked?: boolean;
  /** The connected member's LinkedIn id (ACo...), same as provider_id. */
  user_id?: string | null;
  provider: string; // "linkedin" | "google" | "outlook" | "imap" ...
  created_at?: string;
  metadata?: {
    connection_method?: string;
    products_connection_status?: Record<string, "running" | "disconnected" | "errored">;
  } | null;
};

export type LinkedInNetworkDistance = "SELF" | "FIRST_DEGREE" | "SECOND_DEGREE" | "THIRD_DEGREE" | "OUT_OF_NETWORK";

export type UnipileUserProfile = {
  object?: "UserProfile";
  id: string; // provider id, e.g. ACoA...
  public_identifier?: string | null;
  display_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  profile_url?: string | null;
  public_picture_url?: string | null;
  description?: string | null;
  is_blocked?: boolean;
  specifics?: {
    network_distance?: LinkedInNetworkDistance;
    relation_request_status?: "PENDING" | "IGNORED" | "WITHDRAWN" | null;
    notify_visit_token?: string | null;
    can_send_inmail?: boolean;
    is_open_profile?: boolean;
    is_premium?: boolean;
    /** Only with the linkedin_experience section requested. Read defensively: not verified on a live account. */
    experience?: UnipileExperience[] | null;
    [k: string]: unknown;
  } | null;
};

/** A position from the profile's experience section (v2, linkedin_classic). */
export type UnipileExperience = {
  job_title?: string | null;
  company?: {
    name?: string | null;
    id?: string | null;
    public_identifier?: string | null;
    profile_url?: string | null;
    [k: string]: unknown;
  } | null;
  /** Dates come as strings or {year, month}; null/absent ended_on means current. */
  started_on?: unknown;
  ended_on?: unknown;
  location?: string | null;
  [k: string]: unknown;
};

export type UnipileUser = {
  object?: "User";
  id: string;
  display_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  public_identifier?: string | null;
  profile_url?: string | null;
  public_picture_url?: string | null;
  headline?: string | null;
  /** v2: the member's LinkedIn headline. */
  description?: string | null;
  /** v2 relations include these for LinkedIn members. */
  specifics?: { location?: string | null; industry?: string | null; [k: string]: unknown } | null;
  [k: string]: unknown;
};

export type UnipileRelation = {
  object?: "UserRelation";
  id?: string;
  created_at?: string;
  user: UnipileUser;
};

export type UnipileRelationRequest = {
  object: "RelationRequest";
  type: "sent" | "received";
  id: string;
  created_at?: string;
  message?: string | null;
  user?: UnipileUser;
};

export type UnipileMessage = {
  object?: "Message";
  id: string;
  chat_id: string;
  text?: string | null;
  sender_id?: string | null;
  timestamp: string;
  is_sender?: boolean;
  is_seen?: boolean;
  is_delivered?: boolean;
  is_deleted?: boolean;
  is_event?: boolean;
  sender?: UnipileUser | null;
};

export type UnipileChat = {
  object?: "Chat";
  id: string;
  name?: string | null;
  is_1to1?: boolean;
  is_group?: boolean;
  unread_count?: number;
  user_id?: string | null; // other participant for 1:1 chats
  last_message?: Partial<UnipileMessage> | null;
  last_message_timestamp?: string | null;
  is_archived?: boolean;
  public_picture_url?: string | null;
  updated_at?: string;
};

/** Email attendee (to / cc / from). */
export type UnipileEmailAttendee = { email: string; display_name?: string | null };

export type UnipileEmailSent = { object?: "EmailSent"; id: string; message_id?: string | null };

export type UnipileEmailSender = {
  object?: "EmailSender";
  email: string;
  is_primary: boolean;
  verification_status?: "verified" | "pending" | "unknown";
  display_name?: string | null;
  is_default?: boolean;
};

/** Email object as delivered in email.new webhooks (only the fields we use). */
export type UnipileEmail = {
  object?: "Email";
  id: string;
  message_id?: string | null;
  thread_id?: string | null;
  subject?: string | null;
  date?: string | null;
  from?: UnipileEmailAttendee[] | UnipileEmailAttendee | null;
  to?: UnipileEmailAttendee[] | null;
  snippet?: string | null;
  folders?: string[] | null;
};

/** Hosted Auth providers for mailboxes. */
export const EMAIL_PROVIDERS = ["google", "outlook", "imap"] as const;
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number];

export type Page<T> = { data: T[]; next_cursor?: string | null; has_more?: boolean };

/** Webhook event envelope (POST body delivered to our endpoint). */
export type UnipileWebhookEvent = {
  id: string; // evt_...
  created_at: string;
  account_id: string;
  account_provider?: string;
  account_name?: string;
  application_id?: string;
  type: string;
  payload: unknown;
};

export const SUBSCRIBED_WEBHOOK_EVENTS = [
  "account.add",
  "account.reconnect",
  "account.remove",
  "account.locked",
  "account.unlocked",
  "account.status.running",
  "account.status.errored",
  "account.status.disconnected",
  "account.status.degraded",
  "account.status.partial",
  "message.new",
  "message.update",
  "message.receipt.read",
  "message.receipt.delivery",
  "chat.update",
  "relation.new",
  "email.new",
  "email.new.bounce",
] as const;
