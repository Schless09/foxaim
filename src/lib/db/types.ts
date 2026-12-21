/** Row types for the tables the app reads. Mirrors supabase/migrations. */
import type { CampaignAudience } from "@/lib/campaigns/audience";

export type WorkspaceRole = "viewer" | "member" | "manager" | "admin" | "owner";
export type CompanyRole = "member" | "admin" | "owner";
export const WORKSPACE_ROLES: WorkspaceRole[] = ["viewer", "member", "manager", "admin", "owner"];
export const ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 1, member: 2, manager: 3, admin: 4, owner: 5 };
export const hasRole = (role: WorkspaceRole | null | undefined, min: WorkspaceRole) => !!role && ROLE_RANK[role] >= ROLE_RANK[min];

export type AccountStatus = "pending" | "running" | "errored" | "disconnected" | "degraded" | "partial" | "removed";

/** What an account records: everyone, or only campaign prospects and its network-list people. */
export type ContactScope = "all" | "campaign_and_list";

export type LinkedInAccount = {
  id: string;
  workspace_id: string;
  unipile_account_id: string;
  display_name: string | null;
  provider_id: string | null;
  public_identifier: string | null;
  profile_url: string | null;
  avatar_url: string | null;
  headline: string | null;
  status: AccountStatus;
  status_reason: string | null;
  status_changed_at: string | null;
  is_locked: boolean;
  products: Record<string, string>;
  can_send_inmail: boolean;
  is_paused: boolean;
  paused_reason: string | null;
  next_action_at: string | null;
  last_action_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_chat_sync_at: string | null;
  last_relations_sync_at: string | null;
  relations_bootstrapped: boolean;
  /** Resume point of the one-time full connection import (null when not started or done). */
  relations_backfill_cursor: string | null;
  /** Set once the account's full connection list has been imported. */
  relations_backfilled_at: string | null;
  /** When the next run of the connection import is due (a random minute, set after each run). */
  relations_backfill_next_at: string | null;
  contact_scope: ContactScope;
  /** Connection requests waiting on LinkedIn (see src/lib/accounts/pending-invites.ts). Null: never read. */
  pending_invites_count?: number | null;
  /** Of those, how many were older than 14 days at the last read. */
  pending_invites_stale?: number | null;
  pending_invites_oldest_at?: string | null;
  pending_invites_checked_at?: string | null;
  created_at: string;
  deleted_at: string | null;
};

export type AccountSettings = {
  account_id: string;
  workspace_id: string;
  daily_invite_limit: number;
  daily_message_limit: number;
  daily_inmail_limit: number;
  daily_profile_visit_limit: number;
  daily_action_limit: number;
  timezone: string;
  working_days: number[];
  window_start: string;
  window_end: string;
  min_interval_seconds: number;
  max_interval_seconds: number;
  cooldown_after_actions: number;
  cooldown_minutes: number;
  /** Until then the account sends fewer connection requests a day (see src/lib/engine/warmup.ts). Null: no warm-up. */
  warmup_until?: string | null;
  /** New connection requests wait while the account has this many pending invitations. 0: no cap. */
  max_pending_invites: number;
  /** Pending invitations older than this many days are withdrawn, oldest first. 0: off. */
  auto_withdraw_after_days: number;
  /** At most this many of those withdrawals a day. */
  daily_withdraw_limit: number;
};

export type DailyUsage = {
  account_id: string;
  usage_date: string;
  invites: number;
  messages: number;
  inmails: number;
  profile_visits: number;
  /** Background profile reads (acceptance checks). Included in total_actions. */
  profile_reads: number;
  total_actions: number;
};

export type EmailAccount = {
  id: string;
  workspace_id: string;
  unipile_account_id: string;
  provider: string;
  email_address: string | null;
  display_name: string | null;
  status: AccountStatus;
  status_reason: string | null;
  status_changed_at: string | null;
  is_paused: boolean;
  paused_reason: string | null;
  daily_email_limit: number;
  min_interval_seconds: number;
  max_interval_seconds: number;
  timezone: string;
  next_action_at: string | null;
  last_action_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  created_at: string;
  deleted_at: string | null;
};

export type CampaignStatus = "draft" | "active" | "paused" | "completed" | "archived";
/**
 * "handoff" contacts no one: it queues the lead for approval to move it to Aimfox (see lib/handoffs).
 * "instantly" contacts no one on LinkedIn: it adds the lead to an Instantly campaign (see lib/instantly/step).
 */
export type StepAction = "connection_request" | "message" | "profile_visit" | "inmail" | "email" | "handoff" | "instantly";

export type Campaign = {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  status: CampaignStatus;
  /** Null only on campaigns created before audiences existed; required to launch. */
  audience: CampaignAudience | null;
  start_at: string | null;
  end_at: string | null;
  assignment_mode: "round_robin" | "manual";
  timezone: string;
  working_days: number[];
  window_start: string;
  window_end: string;
  stop_on_reply: boolean;
  /** Note on relationship owners' connection requests (spintax and {{variables}}); empty sends none. */
  owner_note: string;
  missing_variable_policy: "skip" | "fallback";
  variable_fallbacks: Record<string, string>;
  /** Mailbox that sends this campaign's email steps (null = no email steps possible). */
  email_account_id: string | null;
  /** Campaign context for AI drafts, on top of the workspace AI knowledge (e.g. the role being recruited for). */
  ai_brief?: string;
  /** Intent → route, see lib/campaigns/intents.ts. */
  reply_routes: Record<string, string>;
  /** Triggers: see lib/campaigns/triggers.ts. */
  on_accept: "continue" | "branch";
  on_not_accepted: "stop" | "branch";
  invite_timeout_days: number;
  withdraw_on_timeout: boolean;
  /** When to withdraw a pending invitation; null = at invite_timeout_days. */
  withdraw_after_days?: number | null;
  on_linkedin_reply: "stop" | "continue" | "branch";
  on_email_reply: "stop" | "continue" | "branch";
  launched_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type CampaignStep = {
  id: string;
  workspace_id: string;
  campaign_id: string;
  position: number;
  action: StepAction;
  delay_minutes: number;
  template_id: string | null;
  subject: string | null;
  body: string;
  track: import("@/lib/campaigns/triggers").StepTrack;
  /** AI writes this step from `body` (the instructions); a person reviews every draft before it's sent. "smart": the AI first picks the play (pitch, check in, referral ask, wait, skip). */
  ai_mode?: "review" | "smart" | null;
  /** Hand-off steps with ai_mode "smart": optional guidance for RecruiterBrain's check (the body holds the target campaign). */
  ai_instructions?: string | null;
  /**
   * Hand-off steps with ai_mode "smart": the internal campaign that owns the
   * relationship. Leads the AI keeps warm (check in, referral ask, wait) are
   * queued for it instead of staying with the SDR seat; pitches go to the target.
   */
  owner_campaign_id?: string | null;
  /** Trigger steps only: run for these senders ('only') or for everyone but them ('except'); null = every sender. */
  sender_mode?: import("@/lib/campaigns/step-senders").SenderMode | null;
  sender_ids?: string[];
};

export type CampaignSender = { id: string; workspace_id: string; campaign_id: string; account_id: string; is_paused: boolean };

export type CpStatus = "pending" | "in_progress" | "waiting_connection" | "completed" | "replied" | "failed" | "skipped" | "paused" | "unassigned" | "handed_off";
export type ConnectionState = "unknown" | "not_connected" | "pending" | "connected";

export type CampaignProspect = {
  id: string;
  workspace_id: string;
  campaign_id: string;
  prospect_id: string;
  assigned_account_id: string | null;
  status: CpStatus;
  track: CampaignStep["track"];
  track_started_at: string | null;
  replied_via: "linkedin" | "email" | null;
  reply_intent?: string | null;
  current_step: number;
  next_action_at: string | null;
  connection_status: ConnectionState;
  invited_at: string | null;
  invite_withdrawn_at?: string | null;
  connected_at: string | null;
  replied_at: string | null;
  handed_off_at: string | null;
  last_error: string | null;
};

export type Prospect = {
  id: string;
  workspace_id: string;
  first_name: string | null;
  last_name: string | null;
  linkedin_url: string;
  linkedin_url_normalized: string;
  public_identifier: string | null;
  provider_id: string | null;
  company: string | null;
  job_title: string | null;
  email: string | null;
  avatar_url: string | null;
  headline: string | null;
  do_not_contact?: boolean;
  /** The company-wide person record (people), shared by this member's prospects in every workspace. */
  person_id?: string | null;
  created_at: string;
  deleted_at?: string | null;
};

export type JobAction = "connection_request" | "message" | "profile_visit" | "inmail" | "manual_message" | "email" | "withdraw_invite";
export type JobStatus = "scheduled" | "executing" | "succeeded" | "failed" | "unknown" | "cancelled" | "dead";

export type SendingJob = {
  id: string;
  workspace_id: string;
  account_id: string;
  action: JobAction;
  status: JobStatus;
  idempotency_key: string;
  campaign_id: string | null;
  campaign_prospect_id: string | null;
  step_id: string | null;
  prospect_id: string | null;
  conversation_id: string | null;
  target_provider_id: string | null;
  email_account_id: string | null;
  target_email: string | null;
  template_body: string | null;
  rendered_subject: string | null;
  rendered_message: string | null;
  /** The message still needs the prospect's name: rendered after the executor's profile read. */
  render_pending?: boolean;
  scheduled_at: string;
  claimed_at: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  result: Record<string, unknown> | null;
  created_by: string | null;
  /** A relationship owner's connection request (no enrollment; survives campaign-level cancels). */
  is_owner_request: boolean;
  /** withdraw_invite queued by auto-withdraw: the LinkedIn invitation to cancel (no enrollment). */
  invitation_id?: string | null;
};

export type Conversation = {
  id: string;
  workspace_id: string;
  /** "instantly": an email thread (no LinkedIn account; mailbox + thread instead). */
  channel: "linkedin" | "instantly";
  /** LinkedIn conversations only. */
  account_id: string | null;
  unipile_chat_id: string | null;
  /** When the earlier LinkedIn messages were looked up (once per conversation). */
  history_loaded_at: string | null;
  /** LinkedIn conversations only. */
  attendee_provider_id: string | null;
  attendee_name: string | null;
  attendee_avatar_url: string | null;
  attendee_profile_url: string | null;
  attendee_headline: string | null;
  prospect_id: string | null;
  campaign_id: string | null;
  status: "open" | "needs_reply" | "archived";
  unread_count: number;
  last_message_at: string | null;
  last_message_preview: string | null;
  last_message_direction: "inbound" | "outbound" | null;
  is_new_connection: boolean;
  new_connection_at: string | null;
  last_reply_intent?: string | null;
  last_activity_at: string;
  created_at: string;
  // Email threads (channel "instantly")
  instantly_key_env?: string | null;
  instantly_org_id?: string | null;
  mailbox?: string | null;
  thread_id?: string | null;
  lead_email?: string | null;
  subject?: string | null;
  reply_to_email_id?: string | null;
  external_campaign_id?: string | null;
  external_campaign_name?: string | null;
  // The working draft shared by the Unibox and Slack
  draft_body?: string | null;
  draft_subject?: string | null;
  draft_source?: "ai" | "template" | "soft_reject" | "manual" | null;
  draft_template_id?: string | null;
  draft_updated_at?: string | null;
  slack_channel?: string | null;
  slack_ts?: string | null;
  // A reply alert Slack refused: the engine retries it until slack_alert_next_at is cleared
  slack_alert_error?: string | null;
  slack_alert_attempts?: number;
  slack_alert_next_at?: string | null;
  replied_at?: string | null;
};

export type Message = {
  id: string;
  conversation_id: string;
  /** Null for email (Instantly) messages. */
  account_id: string | null;
  unipile_message_id: string | null;
  /** Instantly email id (email threads). */
  external_id?: string | null;
  subject?: string | null;
  sender_label?: string | null;
  direction: "inbound" | "outbound";
  body: string;
  sent_at: string;
  status: "pending" | "sent" | "delivered" | "seen" | "failed";
  job_id: string | null;
};

export type TemplateKind = "connection_request" | "message" | "inmail" | "general";
export type Template = {
  id: string;
  workspace_id: string;
  folder_id: string | null;
  name: string;
  description: string | null;
  kind: TemplateKind;
  subject: string | null;
  /** Offered in the Unibox and Slack as a quick reply, or used as the soft reject. */
  reply_use?: "reply" | "soft_reject" | null;
  body: string;
  variations: string[];
  tags: string[];
  created_at: string;
  updated_at: string;
};

export type Notification = {
  id: string;
  workspace_id: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
};

export const API_KEY_SCOPES = ["campaigns:read", "campaigns:write", "prospects:read", "prospects:write"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Client-visible columns of api_keys (key_hash is never readable). */
export type ApiKey = {
  id: string;
  workspace_id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  created_by: string;
  expires_at: string | null;
  last_used_at: string | null;
  last_used_client: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  created_at: string;
};

/** Result of verify_api_key(): who the request acts as. */
export type ApiKeyPrincipal = {
  key_id: string;
  workspace_id: string;
  user_id: string;
  role: WorkspaceRole;
  scopes: ApiKeyScope[];
};
