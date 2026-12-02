# Architecture

Foxaim is a **modular monolith**: one Next.js 16 App Router application deployed to Vercel, backed by
one Supabase (Postgres + Auth + Realtime) project, talking to LinkedIn only through the Unipile v2 API.
There are no separate services or queues; background work runs from two cron-invoked route handlers.

## Code layout

```
src/
  proxy.ts                 Next 16 "proxy" (formerly middleware): session refresh + auth gate
  app/(auth)/              login, signup, magic link, password reset (rate-limited server actions)
  app/(app)/               signed-in product: dashboard, campaigns, prospects, network, unibox,
                           accounts, templates, workspaces, settings (+ settings/api-keys)
  app/onboarding/          first company + workspace
  app/invite/[token]/      accept a team invitation
  app/auth/                Supabase email callback and sign-out
  app/api/webhooks/unipile Unipile webhook receiver (HMAC verified, persisted, ack fast)
  app/api/accounts/callback Hosted Auth redirect callback
  app/api/cron/{engine,sync} background work (see "Background work")
  app/api/v1/[...path]     public REST API: one catch-all route driven by the operations registry
  app/api/v1/openapi.json  generated OpenAPI 3.1 spec
  app/mcp/                 MCP server endpoint (Streamable HTTP, stateless)
  app/api/oauth/*, app/oauth/authorize, app/.well-known/*   OAuth 2.1 authorization server for MCP
  app/docs/                public developer docs rendered from docs/api.md and docs/mcp.md
  components/              UI (shadcn/radix in components/ui, product components alongside)
  lib/auth/context.ts      session + workspace context, role checks (requireWorkspace, requirePageContext)
  lib/actions.ts           action(schema, fn) wrapper for server actions, UserFacingError, check()
  lib/workspace/           company/workspace creation, switching, notifications actions
  lib/audit.ts             writes audit_logs entries
  lib/rate-limit.ts        enforceRateLimit() over the check_rate_limit SQL function
  lib/logger.ts            structured JSON logging
  lib/cron.ts              cron bearer-token check
  lib/db/types.ts          hand-written TypeScript row types (keep in sync with migrations)
  lib/docs/                loads and renders the public docs (docs/api.md, docs/mcp.md)
  lib/supabase/            server (RLS-bound), browser and admin (service-role) clients
  lib/unipile/             typed v2 client, error classification, mock, webhook signatures
  lib/engine/              safety gate, scheduler, executor, reconciler, worker tick
  lib/sync/                webhooks, inbox, connections (incl. relation backfill), accounts, periodic
  lib/campaigns/           assignment, sequence rules, team-connections, warm-split
  lib/network.ts           team network queries (shared by the Network page and the API)
  lib/prospects/           CSV import, LinkedIn URL parsing, shared ingest (app + API)
  lib/api/                 operations registry, REST/MCP/OpenAPI adapters, API auth, internal-actions list
  lib/mcp/server.ts        builds MCP tools from the operations registry
  lib/oauth/               OAuth authorize/token/validate logic
  lib/spintax, lib/personalization   pure, unit-tested text logic
  lib/env.ts               zod-validated server environment
supabase/migrations/       schema, RLS, engine SQL functions (see DATABASE.md)
```

Server actions live next to their pages in `actions.ts` files. Every one of them must be either exposed
through the operations registry or listed as internal-only (see "Public API layer").

## Request authentication

- **Browser users**: Supabase Auth session cookies. `src/proxy.ts` refreshes the session on every request
  and redirects signed-out users to `/login` (API paths get `401`). Public paths: `/login`, `/signup`,
  `/auth`, `/forgot-password`, `/invite`, `/api/webhooks`, `/api/cron`.
- **API / MCP / OAuth / docs** (`/api/v1`, `/mcp`, `/.well-known/*`, `/api/oauth/*`, `/docs`): the proxy
  skips session handling entirely. API and MCP requests authenticate per request with an API key
  (`fxa_...`) or OAuth access token (`fxat_...`) in `src/lib/api/auth.ts`.
- **Cron**: `Authorization: Bearer $CRON_SECRET`, compared in constant time (`src/lib/cron.ts`). Without
  `CRON_SECRET`, cron endpoints are open outside production only.
- **Webhooks**: `unipile-signature` HMAC (`src/lib/unipile/webhook-signature.ts`); unsigned webhooks are
  rejected in live mode.
- If Supabase redirects an email link to the site root (`/?code=...`), the proxy forwards it to
  `/auth/callback` so the code isn't lost.

## Tenant isolation

- Hierarchy: **company → workspaces → members**. Every workspace-owned table has `workspace_id`, and child
  rows use **composite foreign keys** `(workspace_id, x_id)`, so a row can never reference another
  tenant's data, even through a bug.
- RLS is enabled on every table. Reads need membership; writes need a role:
  viewer < member < manager < admin < owner. Company owners and admins inherit access to all of the
  company's workspaces.
- Server actions re-verify membership (`requireWorkspace`). The active-workspace cookie is only a
  preference, checked against real memberships.
- The service-role client (`lib/supabase/admin.ts`) is used only after authorization, or in workers and
  webhooks that derive the tenant from database rows. The public API also uses it, so **every API query
  must be explicitly scoped to the key's workspace**. It is never imported by client components
  (`tests/unit/architecture.test.ts` enforces this).
- Admins can't grant roles above their own (RLS `with check`).

## Sending engine

```
scheduler ──creates──▶ sending_jobs ──▶ executor ──▶ engine_claim_job() ──▶ Unipile
 (campaigns)           (idempotency key,             (SQL: locks job + account row,
                        message stored)               checks limits/hours/pacing/health)
```

- **`engine_claim_job`** (Postgres) is the global safety gate. In one transaction it locks the job
  (`SKIP LOCKED`) and the LinkedIn account row, then checks emergency stop, account health and pause,
  working hours in the account's timezone, randomized pacing with cooldowns, and per-action plus total
  daily ceilings across **all** campaigns that share the account. Only then does it consume quota.
  Concurrency tests (`tests/db/engine.test.ts`) prove ceilings hold under parallel claims.
- Manual Unibox replies use the same gate. They skip hours and pacing but respect health, emergency
  stop, and the message ceiling.
- Each job has an idempotency key (`cp:<enrollment>:step:<step>`) and stores the **template and the
  generated message before sending**. Retries, revivals after pauses, and reconciliation always reuse
  that stored text.
- Outcomes are classified. A timeout, network drop or 5xx is **unknown** and is never resent blindly:
  the reconciler (`lib/engine/reconcile.ts`) asks LinkedIn (profile invitation status, or chat messages)
  whether it happened first. Stuck `executing` jobs also become unknown (`engine_mark_stale_jobs`).
- Errors are handled by type:
  - Auth errors mark the account `disconnected`, cancel its jobs, and notify managers.
  - `provider/too_many_requests` or `cannot_resend_yet` pause the account.
  - `api/too_many_requests` honors `Retry-After`.
  - Other transient failures are retried with backoff up to `max_attempts`, then go to `dead`.
- Before a connection request or message, the executor reads the profile's `network_distance`, so a lead
  who is already connected never gets an invitation and a message never goes to a non-connection.
- In workspace **test mode** the executor simulates the action (outcome `simulated`) and never calls Unipile.
- Every attempt is appended to `sending_logs`: account, prospect, campaign, final text and result.
- Only `lib/engine/executor.ts` may call LinkedIn-mutating Unipile methods (enforced by a test).
- An invitation not accepted within `INVITE_EXPIRY_DAYS` (30) ends that prospect's sequence: the
  scheduler marks the enrollment `completed` with `last_error = "Invitation not accepted"`. The
  invitation itself is not withdrawn on LinkedIn.
- The scheduler creates at most 3 new jobs per account per tick (`MAX_NEW_JOBS_PER_ACCOUNT_PER_TICK`).

## Background work

| Route | Schedule (`vercel.json`) | Does |
|---|---|---|
| `/api/cron/engine` | every minute | `runEngineTick` (`lib/engine/worker.ts`): process webhook backlog → reconcile unknown jobs → schedule campaign steps → execute due jobs (at most one per account per tick, 4 parallel workers, ~50 s budget) |
| `/api/cron/sync` | hourly (`:17`) | `runPeriodicSync` (`lib/sync/periodic.ts`): refresh account status; every ~3-5 h per account reconcile relations and check pending invitations; continue the one-time relation backfill; retention cleanup |

Order in the engine tick matters: webhooks first (acceptances unblock steps), reconciliation before
anything could resend.

Retention cleanup deletes processed webhook payloads after `workspace_settings.webhook_retention_days`
(unattributed ones after 3 days), expired hosted-auth sessions after a day, and read notifications after
60 days. Accounts in test-mode workspaces are never read from LinkedIn.

## New connection detection

Unipile v2 provides `relation.new`, but documents a delay of **up to 6 hours** for LinkedIn. Foxaim
combines three supported signals, all funnelled into one idempotent `recordNewConnection()`
(`lib/sync/connections.ts`), deduplicated by `(account, person)`:

1. The `relation.new` webhook.
2. When an invitation **with a note** is accepted, LinkedIn opens a chat containing only that note.
   A `message.new` event with our exact note, sent to that person by that account, confirms acceptance.
3. Reconciliation a few times a day: new relations are diffed against known relations (the first run only
   bootstraps), and the profile `network_distance` is checked for invitations pending over 12 hours.

Each acceptance creates a `connection_event`, a NEW CONNECTION timeline entry in the Unibox (visible
even with no messages), a notification naming the receiving account and the campaign, and advances the
prospect's sequence. The next step is still scheduled through the safety gate.

## Team network and 1st-degree routing

- **Relation backfill.** After an account's relations are bootstrapped, its **full** connection list is
  imported once into `linkedin_relations` (`backfillRelations`), resumable via
  `linkedin_accounts.relations_backfill_cursor`. Each hourly sync runs it with 60% probability for 1-3
  pages of 50 (about 1,500 connections a day), to stay within Unipile's recommended read volume.
  `relations_backfilled_at` marks completion; the incremental sync keeps it current afterwards.
- **Network** (`lib/network.ts`, view `team_network`): one row per person with every teammate connected
  to them and whether they're a prospect, in a campaign or in a conversation. Used by the Network page
  and the `find_connections` API operation.
- **First-degree check** (`lib/campaigns/team-connections.ts`): when leads are added (CSV import, the
  app, or the API), they are matched against `linkedin_relations` by provider id or public identifier.
  No LinkedIn reads; accounts whose backfill hasn't finished are reported as `still_syncing`.
- **Warm split** (`lib/campaigns/warm-split.ts`): already-connected leads can be moved into a
  message-only **draft** campaign (the source sequence without connection requests), each pre-assigned
  to the teammate who knows them. Only never-contacted enrollments move; queued jobs are cancelled.
- **Primary sender** (`workspace_settings.primary_sender_account_id`): when several teammates know a
  lead, the primary sender takes it if it is connected to the lead and can send; otherwise a campaign
  sender, then the least-loaded connected teammate.

## Public API layer

Defined once in `src/lib/api/operations.ts`. Each operation (name, description, zod input, scope,
annotations, handler) becomes:

- a REST endpoint under `/api/v1` (`src/app/api/v1/[...path]/route.ts` + `lib/api/rest.ts`),
- an MCP tool (`lib/mcp/server.ts`; tools outside the connection's scopes are hidden),
- an entry in `/api/v1/openapi.json` (`lib/api/openapi.ts`).

Handlers share logic with the app's server actions (`lib/api/v1.ts`, `lib/api/library.ts`,
`lib/prospects/ingest.ts`, `lib/network.ts`). `tests/unit/api-coverage.test.ts` fails unless every
server action is listed in an operation's `covers` or in `INTERNAL_ONLY`
(`lib/api/internal-actions.ts`), and unless every operation is documented in `docs/api.md` and
`docs/mcp.md`. Rules for changing it are in `AGENTS.md`.

Auth: API keys (hashed, workspace-scoped, act as their creator; need the creator to keep the manager
role) and OAuth 2.1 grants (PKCE S256, dynamic client registration, 1 h access tokens, 60-day rotating
refresh tokens). Both are rate-limited to 120 requests/min per key or grant via `check_rate_limit`.
Writes are audited with `api_key_id` / `oauth_grant_id`.

## Realtime

`conversations`, `messages`, `notifications`, `connection_events` and `linkedin_accounts` are in the
`supabase_realtime` publication. Realtime evaluates RLS per subscriber, so the Unibox and notification
bell receive only their tenant's rows.

## Key design decisions

These are inferred from code comments and commit history; there are no formal ADRs.

| Decision | Rationale (from the code) |
|---|---|
| Safety gate in Postgres, not app code | Limits must hold across concurrent cron workers and all campaigns sharing an account; row locks in one transaction make that provable. |
| Store the rendered message before sending; unknown outcomes are reconciled, never resent | LinkedIn actions are not idempotent; a duplicate invite or message is worse than a delay. |
| Composite `(workspace_id, id)` foreign keys | Cross-tenant references become impossible at the database level, not only by RLS. |
| Webhooks persisted first, processed by the engine tick | Unipile needs a fast ack; processing is retried from `webhook_events`. |
| One operations registry for REST, MCP and OpenAPI | The surfaces can't drift; the coverage test forces an explicit expose/internal decision for every feature. |
| Local Supabase for development, hosted only for production | Dev never touches production data; `next dev` warns when pointed at a hosted project. |
| Classic dynamic rendering (no Cache Components) | Almost every route depends on the signed-in user and active workspace (`next.config.ts`). |
| Sparse LinkedIn reads (webhooks first, jittered reconciliation, paced backfill) | Unipile v2 does not cache LinkedIn data; every read counts against LinkedIn limits. |
