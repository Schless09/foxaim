# Foxaim

A multi-tenant LinkedIn outreach platform (an Aimfox / HeyReach alternative) built on
**Next.js 16 (App Router) + Supabase + Unipile API v2**.

- Multiple companies and workspaces per user, with five roles enforced by Postgres RLS
- LinkedIn accounts connected with Unipile Hosted Auth (no passwords stored, ever)
- Campaigns that only use the sender accounts you explicitly select, with round-robin or manual assignment
- Aimfox-style spintax (`{SPIN}Hi|Hey{ENDSPIN}`) plus `{{variables}}`, with live and variation previews
- Sequences: connection request, message after acceptance, follow-ups, profile visit, InMail
- A single transactional **safety gate** that every outbound action passes through
- **Unibox**: three-column unified inbox with real-time updates and first-class **new connection** events
- Test mode (simulated sends), emergency stop, audit logs, in-app notifications

---

## Quick start

Development runs against a **local Supabase** in Docker; production uses the hosted project.
The two never share data.

Prerequisites: Node 24 LTS (or 22.12+) and Docker Desktop (or OrbStack) installed and running.

```bash
npm install
```

```bash
npm run db:start     # local Supabase in Docker; applies supabase/migrations/* on first run
```

```bash
npm run db:env       # writes the local URL and keys into .env.local (FOXAIM_SUPABASE_*)
```

```bash
npm run dev          # http://localhost:3000
```

Local tools while `db:start` is running:

- **Studio** at http://127.0.0.1:54323 to browse tables and auth users
- **Mailpit** at http://127.0.0.1:54324 to open sign-up confirmations, magic links and password resets
  (local Supabase never sends real email)

Day-to-day commands:

| Command | What it does |
|---|---|
| `npm run db:reset` | Wipes the local database and re-applies every migration |
| `npm run db:new <name>` | Creates a new migration file in `supabase/migrations/` |
| `npm run db:stop` | Stops the local containers (data is kept until `db:reset`) |

If `next dev` is ever pointed at a hosted project, the server logs a warning on first use.

### Dev vs prod

| | Development | Production |
|---|---|---|
| Database | Local Supabase (`npm run db:start`) | Hosted project `hkkofkslnulzzuurpoml` |
| `FOXAIM_SUPABASE_*` | `.env.local`, written by `npm run db:env` | Vercel project environment variables |
| Email | Mailpit (local inbox) | Supabase SMTP settings |

Schema changes go **local first, then prod**:

1. `npm run db:new add_something`, write the SQL, then `npm run db:reset` to test it locally.
2. Commit the migration with the code that needs it.
3. Before (or as) that code deploys, apply it to production. One-time setup: `npx supabase login`, then
   `npm run db:link:prod`. After that, each time: `npm run db:push:prod` (it shows the pending
   migrations and asks before applying).

> **First push only:** run `npx supabase migration list --linked`. If the *Remote* column is empty
> but the hosted database already has the tables (schema applied by hand, e.g. in the SQL editor),
> mark the existing migrations as applied so they are not run twice:
> `npx supabase migration repair --linked --status applied 20261201000001 20261201000002 20261201000003 20261201000004 20261201000005 20261201000006`

With `UNIPILE_MODE=mock` (the default), Hosted Auth, profile lookups and sends are served by an
in-memory mock, so you can click through the whole product without a Unipile key. New workspaces also
start in **test mode**, which simulates every LinkedIn action even when Unipile is live.

### Going live

1. Set `UNIPILE_MODE=live`, `FOXAIM_UNIPILE_API_KEY`, `APP_SECRET`, `CRON_SECRET`, and `FOXAIM_APP_URL`. `FOXAIM_APP_URL` is the public URL (e.g. `https://foxaim.vercel.app`); OAuth discovery for MCP clients, invites and email links are built from it. On Vercel it falls back to the project's production domain when unset.
2. Register the application-wide webhook once (platform operator, not per tenant):
   ```bash
   FOXAIM_UNIPILE_API_KEY=... FOXAIM_APP_URL=https://your.app npm run unipile:webhook
   ```
   Store the printed secret as `UNIPILE_WEBHOOK_SECRET`. In live mode, unsigned webhooks are rejected.
3. Deploy to Vercel. `vercel.json` schedules `/api/cron/engine` every minute and `/api/cron/sync` hourly.
   Per-minute crons need a Vercel Pro plan. Otherwise, call those endpoints from any scheduler (for
   example Supabase `pg_cron` + `pg_net`) with `Authorization: Bearer $CRON_SECRET`.
4. In each workspace, an admin turns off **Test mode** in Settings.

In Supabase Auth, enable email confirmations and add `https://your.app/auth/callback` to the redirect URLs.

---

## Architecture (modular monolith)

```
src/
  app/(auth)        login, signup, password reset (rate limited server actions)
  app/(app)         dashboard, campaigns, prospects, unibox, accounts, templates, workspaces, settings
  app/api/webhooks  Unipile webhook receiver (HMAC verified, persisted, ack < 5s)
  app/api/accounts  Hosted Auth redirect callback
  app/api/cron      engine tick (1 min) + periodic sync (hourly)
  lib/auth          session + workspace context, role checks (server-side)
  lib/unipile       typed v2 client, error classification, mock, webhook signatures
  lib/engine        safety gate, scheduler, executor, reconciler, worker tick
  lib/sync          webhooks, inbox, connections, accounts, periodic reconciliation
  lib/spintax       Aimfox-style spintax parser (pure, tested)
  lib/personalization, lib/prospects, lib/campaigns   pure domain logic (tested)
supabase/migrations  schema, RLS, engine SQL functions
```

### Tenant isolation

- Every workspace-owned table has `workspace_id`, and child rows use **composite foreign keys**
  `(workspace_id, x_id)`, so a row can never reference another tenant's data, even through a bug.
- RLS is enabled on every table. Reads need membership; writes need a role:
  viewer < member < manager < admin < owner. Company owners and admins inherit access to all of the
  company's workspaces.
- Server actions re-verify membership (`requireWorkspace`). The active-workspace cookie is only a
  preference, checked against real memberships.
- The service-role client is used only after authorization, or in workers and webhooks that derive the
  tenant from database rows. It is never imported by client components (an architecture test enforces this).
- Admins can't grant roles above their own (RLS `with check`).

### Sending engine (separate from campaigns)

```
scheduler ──creates──▶ sending_jobs ──▶ executor ──▶ engine_claim_job() ──▶ Unipile
 (campaigns)           (idempotency key,             (SQL: locks job + account row,
                        message stored)               checks limits/hours/pacing/health)
```

- **`engine_claim_job`** (Postgres) is the global safety gate. In one transaction it locks the job
  (`SKIP LOCKED`) and the LinkedIn account row, then checks emergency stop, account health and pause,
  working hours in the account's timezone, randomized pacing with cooldowns, and per-action plus total
  daily ceilings across **all** campaigns that share the account. Only then does it consume quota.
  Concurrency tests prove ceilings hold under parallel claims.
- **Contact cooldown:** one person is never worked by two sender accounts at once. Before a campaign
  job sends, the gate checks whether a different account in the workspace contacted the same person
  (invite, message, InMail, manual reply, or a message sent from the LinkedIn app) within the
  workspace's cooldown (default and maximum 45 days; 0 turns it off). If so, the job is cancelled and
  the prospect is skipped with the reason. The check runs under a per-prospect lock, so concurrent
  claims can't both pass. Same-account follow-ups, profile visits, manual replies and
  relationship-owner requests are exempt. Adding prospects warns about people another account
  contacted recently, and the scheduler assigns them to that same account when it's a sender.
- **Atlas sync:** with Atlas connected (Settings, Atlas: API key plus the Atlas user to attribute
  records to), the first reply from someone a campaign reached queues them for Atlas. The engine tick
  finds them by LinkedIn URL or creates them (a candidate for recruiting campaigns, a contact for
  business development ones), adds the conversation as a note, and optionally adds them to a list.
  Failures retry with backoff (6 attempts). The key is encrypted with a key derived from
  `APP_SECRET`, so changing `APP_SECRET` means reconnecting Atlas. In `UNIPILE_MODE=mock` no Atlas
  calls are made.
- Manual Unibox replies use the same gate. They skip hours and pacing but respect health, emergency
  stop, and the message ceiling.
- Each job has an idempotency key (`cp:<enrollment>:step:<step>`) and stores the **template and the
  generated message before sending**. Retries, revivals after pauses, and reconciliation always reuse
  that stored text.
- Outcomes are classified. A timeout, network drop or 5xx is **unknown** and is never resent blindly:
  the reconciler asks LinkedIn (profile invitation status, or chat messages) whether it happened first.
  Stuck `executing` jobs also become unknown.
- Errors are handled by type:
  - Auth errors mark the account `disconnected`, cancel its jobs, and notify managers.
  - `provider/too_many_requests` or `cannot_resend_yet` pause the account.
  - `api/too_many_requests` honors `Retry-After`.
  - Repeated failures go to a dead letter.
- Every attempt is appended to `sending_logs`: account, prospect, campaign, final text and result.
- Only `lib/engine/executor.ts` may call LinkedIn-mutating Unipile methods (enforced by a test).

### New connection detection

Unipile v2 provides `relation.new`, but documents a delay of **up to 6 hours** for LinkedIn. Foxaim
combines three supported signals, all funnelled into one idempotent `recordNewConnection()`, which is
deduplicated by `(account, person)`:

1. The `relation.new` webhook.
2. When an invitation **with a note** is accepted, LinkedIn opens a chat containing only that note.
   A `message.new` event with our exact note, sent to that person by that account, confirms acceptance.
3. Reconciliation a few times a day: new relations are diffed against known relations (the first run only
   bootstraps), and the profile `network_distance` is checked for invitations pending over 12 hours.

Each acceptance creates a `connection_event`, a NEW CONNECTION timeline entry in the Unibox (visible
even with no messages), a notification naming the receiving account and the campaign, and advances the
prospect's sequence. The next step is still scheduled through the safety gate.

---

## Unipile v2 integration notes and limitations

All endpoints were checked against https://developer.unipile.com/v2.0 (Dec 2026).

| Feature | Endpoint used |
| --- | --- |
| Hosted Auth (new / reconnect) | `POST /v2/auth/link` (`providers` or `account_id`, `redirect_uri`, `state`) |
| Account status | `GET /v2/accounts/{id}`, webhooks `account.status.*`, `account.add/reconnect/remove/locked` |
| Resolve profile | `GET /v2/{acc}/users/{public_identifier}?variant=linkedin_classic` |
| Invitation | `POST /v2/{acc}/users/me/relation-requests` `{user_id, message}` |
| Profile visit | profile `notify_visit_token` → `POST /v2/{acc}/users/visit-profile?token=` |
| New chat / InMail | `POST /v2/{acc}/chats/send` `{text, users_ids, specifics.linkedin.classic.inmail}` |
| Reply | `POST /v2/{acc}/chats/{chat}/messages/send` |
| Relations | `GET /v2/{acc}/users/me/relations` (cursor) |
| Webhooks | `POST /v2/webhooks/endpoints/`, verified with `unipile-signature` (HMAC-SHA256 of `t.body`) |

Known limitations:

- **v2 doesn't cache LinkedIn data.** Every read goes to LinkedIn through Unipile's limiter (about 100
  reads per route per day by default). Foxaim relies on webhooks and keeps reconciliation sparse.
- **Account deletion:** no delete-account endpoint was found in the v2 docs. Removing an account in
  Foxaim stops all activity and detaches it from the workspace; delete it in the Unipile dashboard if needed.
- **Read receipts toward LinkedIn:** marking a conversation read in Foxaim is local, because the v2
  read-status endpoint wasn't verified.
- `GET /v2/{acc}/chats/{chat_id}` is only used as a best-effort fallback to find the other participant
  of a chat started outside Foxaim.
- The exact error type for LinkedIn's weekly invitation limit (documented as 422 `cannot_resend_yet`)
  is matched on both type and detail.
- Limits in Foxaim are conservative application safeguards, **not** LinkedIn-approved thresholds.

---

## Public API

See [docs/api.md](docs/api.md) for the `/api/v1` reference (API keys, campaigns, adding prospects) and [docs/mcp.md](docs/mcp.md) for connecting Claude, Cursor and Codex via MCP. These files are also published as public pages at `/docs`, `/docs/api` and `/docs/mcp` (rendered at build time, so editing the Markdown updates the site on the next deploy).

The API surface is defined once in `src/lib/api/operations.ts`: each operation becomes a REST endpoint, an MCP tool and an entry in the OpenAPI spec at `/api/v1/openapi.json`. A test makes every new server action either exposed there or listed as internal-only; see "Public API and MCP" in `AGENTS.md`.

## Testing

```bash
npm test                 # unit tests (spintax, personalization, CSV, assignment, Unipile client, signatures, architecture)
```

```bash
npm run test:db          # Postgres integration: RLS isolation, role escalation, safety gate concurrency, dedupe
```

`test:db` needs a Postgres instance (`TEST_DATABASE_URL`, default `postgres://postgres@localhost:54329/postgres`).
It creates a throwaway database, applies a small Supabase shim (`supabase/tests/supabase_shim.sql`) and
all migrations, then runs as real `authenticated` users with RLS.

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm run build
```
