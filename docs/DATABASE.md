# Database

Supabase Postgres 15. The schema is defined entirely by `supabase/migrations/*.sql` (applied in filename
order); there is no ORM. TypeScript row types are hand-written in `src/lib/db/types.ts`, so update them
when you change a table.

## Migrations

| File | Adds |
|---|---|
| `20261201000001_tenancy.sql` | Roles, profiles, companies, workspaces, members, settings, invitations, audit log, rate limiter, role helper functions, `create_company`, `create_workspace`, `accept_invitation` |
| `20261201000002_domain.sql` | LinkedIn accounts and settings, hosted-auth sessions, relations, templates, prospects, tags, campaigns, inbox, notifications, activities |
| `20261201000003_engine.sql` | Daily usage, sending jobs and logs, webhook events, `engine_*` functions (safety gate) |
| `20261201000004_rls.sql` | Row-level security policies for everything above |
| `20261201000005_realtime.sql` | Adds inbox, notification and account tables to `supabase_realtime` |
| `20261201000006_api_keys.sql` | `api_keys`, `audit_logs.api_key_id`, key create/revoke/verify RPCs |
| `20261201000007_oauth.sql` | OAuth clients, codes, grants, access tokens, `audit_logs.oauth_grant_id`, OAuth RPCs |
| `20261202000001_team_connections.sql` | Relation backfill columns on `linkedin_accounts`, relation indexes, `workspace_settings.primary_sender_account_id` |
| `20261203000001_team_network.sql` | Profile columns on `linkedin_relations`, viewer read policy, `team_network` view, resets backfill so existing rows get details |

Workflow (local first, then production) is in [DEPLOYMENT.md](DEPLOYMENT.md#database-migrations).
DB integration tests apply every migration to a fresh database, so a migration that breaks
`npm run test:db` will also break production.

## Tenancy model

```
auth.users ─1:1─ profiles
companies ─< company_members >─ auth.users          (company_role: member < admin < owner)
companies ─< workspaces ─< workspace_members >─ auth.users   (workspace_role: viewer < member < manager < admin < owner)
workspaces ─1:1─ workspace_settings                  (test_mode, emergency_stop, default_timezone,
                                                      webhook_retention_days, primary_sender_account_id)
companies ─< invitations                             (token_hash, 7-day expiry, company + workspace role)
```

- Role enums are **ordered**, so `role >= 'manager'` means "manager or higher".
- `workspace_role_of(ws)` returns the caller's effective role: explicit workspace membership, or
  `admin`/`owner` inherited from the company. `has_workspace_role(ws, min)` and
  `has_company_role(company, min)` are what RLS policies call.
- New auth users get a `profiles` row via the `on_auth_user_created` trigger.
- Every workspace-owned table exposes `unique (workspace_id, id)` and children reference it with a
  **composite foreign key**, so cross-tenant references are impossible.
- Soft deletes: `companies`, `workspaces`, `linkedin_accounts`, `prospects`, `campaigns` have `deleted_at`.

## Domain tables

| Table | Purpose / notable columns |
|---|---|
| `linkedin_accounts` | One Unipile account (globally unique `unipile_account_id`, belongs to one workspace). Status (`pending, running, errored, disconnected, degraded, partial, removed`), lock and pause flags, **engine pacing state** (`next_action_at`, `burst_count`), sync state (`last_relations_sync_at`, `relations_bootstrapped`, `relations_backfill_cursor`, `relations_backfilled_at`) |
| `account_settings` | 1:1 with account, created by trigger. Daily limits per action and total, timezone, working days and window, min/max interval, cooldown. Defaults: 20 invites, 40 messages, 10 InMails, 30 visits, 80 total per day. App safeguards, **not** LinkedIn thresholds |
| `unipile_auth_sessions` | Pending Hosted Auth flows (`state_hash`, `create` or `reconnect`). Service role only |
| `linkedin_relations` | Each account's 1st-degree connections (`account_id, provider_id` PK) with name, headline, location, industry, profile/avatar URL, `connected_at`. `public_identifier` stored lowercased. Written by the service role; workspace viewers can read |
| `templates`, `template_folders` | Saved messages; `template_kind`: `connection_request, message, inmail, general` |
| `prospects` | Unique per workspace by `linkedin_url_normalized`; `provider_id` resolved lazily via Unipile; `source` (e.g. `csv`, `api:claude-code`) |
| `prospect_custom_fields` | Key/value personalization (`key ~ '^[a-z0-9_]{1,64}$'`) |
| `tags`, `prospect_tags` | Case-insensitively unique tag names per workspace |
| `campaigns` | Status `draft, active, paused, completed, archived`; `assignment_mode` `round_robin` or `manual`; schedule window; `stop_on_reply`; `missing_variable_policy` `skip` or `fallback` with `variable_fallbacks` |
| `campaign_senders` | Accounts explicitly selected for a campaign (can be paused per campaign) |
| `campaign_steps` | Ordered sequence: `connection_request, message, profile_visit, inmail`, `delay_minutes`, `body` (spintax + variables) |
| `campaign_prospects` | Enrollment: unique `(campaign_id, prospect_id)`, `assigned_account_id`, status (`pending, in_progress, waiting_connection, completed, replied, failed, skipped, paused, unassigned`), `current_step`, `connection_status` |
| `conversations` | One per `(account, attendee_provider_id)`; Unibox status `open, needs_reply, archived`; `is_new_connection`; `last_activity_at` drives ordering |
| `messages` | Deduplicated by `(account_id, unipile_message_id)`; `job_id` links outbound engine sends |
| `connection_events` | One acceptance per `(account_id, provider_id)`; `source`: `webhook_relation, webhook_message, reconcile_relations, reconcile_profile` |
| `inbox_events` | Conversation timeline entries (`new_connection, invitation_sent, campaign_assigned, note`) |
| `internal_notes` | Team notes on a prospect or conversation |
| `notifications` | Per-user in-app notifications |
| `activities` | Workspace activity feed |
| `audit_logs` | Who did what; `api_key_id` / `oauth_grant_id` when done through the API |
| `rate_limits` | Fixed-window counters for `check_rate_limit(key, limit, window)`. Service role only |

### Views

`team_network` (`security_invoker`): one row per `(workspace_id, provider_id)` aggregating
`linkedin_relations` across accounts, with `account_ids`, `teammate_count`, and flags `is_prospect`,
`in_campaign`, `has_conversation`. The caller's RLS applies to everything it reads.

## Engine tables and functions

| Object | Purpose |
|---|---|
| `sending_jobs` | One outbound action. Unique `idempotency_key` (`cp:<campaign_prospect_id>:step:<step_id>`), `template_body` and `rendered_message` stored once and reused on retries, `job_action` (`connection_request, message, profile_visit, inmail, manual_message`), `job_status` (`scheduled, executing, succeeded, failed, unknown, cancelled, dead`), `attempts`/`max_attempts` (default 3), `defer_reason` |
| `sending_logs` | Append-only record of every attempt and its result |
| `account_daily_usage` | Per account per local day counters consumed by the safety gate |
| `webhook_events` | Persisted Unipile webhooks, processed by the engine tick; pruned by retention |
| `engine_claim_job(job, now)` | **The safety gate.** Locks job (`SKIP LOCKED`) and account; checks emergency stop, health, pause, working hours, pacing, cooldown and daily ceilings; consumes quota. Called via `lib/engine/safety.ts` |
| `engine_next_window(...)` | Next allowed send time in the account's timezone |
| `engine_mark_stale_jobs(interval)` | `executing` jobs older than the interval become `unknown` |
| `engine_cancel_jobs`, `engine_cancel_account_jobs` | Cancel queued jobs for a campaign/account |

## API and OAuth tables

| Object | Purpose |
|---|---|
| `api_keys` | `key_hash` (sha256), display `prefix`, `scopes` ⊆ `{campaigns:read, prospects:read, prospects:write}`, expiry, revocation, `last_used_client` |
| `create_api_key`, `revoke_api_key`, `verify_api_key` | Key lifecycle; verification also checks the creator still has the manager role |
| `oauth_clients`, `oauth_auth_codes`, `oauth_grants`, `oauth_access_tokens` | OAuth 2.1 for MCP. Secrets stored hashed (`oauth_hash`) |
| `oauth_create_auth_code`, `oauth_exchange_code`, `oauth_refresh`, `verify_oauth_token`, `oauth_revoke_token`, `revoke_oauth_grant` | OAuth flow RPCs. `oauth_create_auth_code` holds its own scope allow-list |

Adding a scope means updating the check constraints on `api_keys` and `oauth_grants`, the list inside
`oauth_create_auth_code`, `API_KEY_SCOPES` in code, and the scope text in the UI (see `AGENTS.md`).

## Row-level security

- Default deny: RLS is enabled on every table (`20261201000004_rls.sql`, plus later migrations) and only
  explicit policies grant access.
- Role model, as documented in that migration:

  | Role | Can |
  |---|---|
  | viewer | read only |
  | member | prospects, templates, tags, notes, inbox replies |
  | manager | campaigns, LinkedIn account pause/limits, own API keys |
  | admin | workspace settings, members, account removal, all API keys |
  | owner | everything |

- Tables written only by the server (engine, webhooks, sync) have read policies for members and **no
  write policies**, so only the service role can modify them. `linkedin_relations` follows this (viewer
  read since `team_network`). `unipile_auth_sessions` and `rate_limits` have no policies at all.
- The service role bypasses RLS, so code using `createAdminClient()` must scope every query by
  `workspace_id` itself.

DB tests that prove isolation: `tests/db/rls.test.ts` (tenant isolation, role escalation),
`tests/db/engine.test.ts` (gate concurrency), `tests/db/api-keys.test.ts`, `tests/db/oauth.test.ts`,
`tests/db/sync.test.ts`.
