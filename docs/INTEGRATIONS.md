# Integrations

| Service | Used for | Code |
|---|---|---|
| Unipile API v2 | Everything LinkedIn: Hosted Auth, profiles, invitations, messages, InMail, relations, webhooks | `src/lib/unipile/` |
| Supabase | Postgres (schema, RLS, engine SQL), Auth (email/password, magic link), Realtime | `src/lib/supabase/`, `supabase/` |
| Vercel | Hosting and cron (`vercel.json`) | `src/app/api/cron/*` |
| MCP clients (Claude, Cursor, Codex, ...) | Consumers of the public API / MCP server | see [mcp.md](mcp.md) |

## Unipile v2

### Modes

`UNIPILE_MODE` (`src/lib/env.ts`):

- `mock` (default): `src/lib/unipile/mock.ts` serves Hosted Auth, profile lookups and sends in memory.
  No network calls; no API key needed.
- `live`: real API at `UNIPILE_API_URL` (default `https://api.unipile.com/v2`), requires
  `FOXAIM_UNIPILE_API_KEY`.

Independently, each workspace has **test mode** (`workspace_settings.test_mode`, on by default): the
executor simulates every action and periodic sync never reads from LinkedIn, even in live mode.

Only `src/lib/engine/executor.ts` may call LinkedIn-mutating methods of the client
(`tests/unit/architecture.test.ts`). Errors are classified in `src/lib/unipile/errors.ts`.

### Endpoints used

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

### Hosted Auth

`connectAccount` / `reconnectAccount` (accounts page, manager role, 10 per user per hour) call
`startHostedAuth` (`src/lib/sync/accounts.ts`), which generates a random `state`, stores its sha256 in
`unipile_auth_sessions` with an expiry, and redirects to Unipile. (`APP_SECRET` is not involved, despite
the comment in `.env.example`.) The account is attached to the
workspace when Unipile redirects to `/api/accounts/callback` and/or sends `account.add` /
`account.reconnect`.

### Webhooks

One application-wide endpoint, registered once by the platform operator with
`npm run unipile:webhook` (`scripts/register-unipile-webhook.mjs`). It subscribes to:

`account.add`, `account.reconnect`, `account.remove`, `account.locked`, `account.unlocked`,
`account.status.{running,errored,disconnected,degraded,partial}`, `message.new`, `message.update`,
`message.receipt.read`, `message.receipt.delivery`, `chat.update`, `relation.new`.

`/api/webhooks/unipile` verifies the signature (unsigned webhooks get `503` in live mode), rejects bodies
over 512 KB, persists the event to `webhook_events`, acknowledges, and processes it after the response
(`after()`); the engine tick retries anything left unprocessed. Handlers are in `src/lib/sync/webhooks.ts`.

### Known limitations

- **v2 doesn't cache LinkedIn data.** Every read goes to LinkedIn through Unipile's limiter (about 100
  reads per route per day by default). Foxaim relies on webhooks, keeps reconciliation sparse (every
  ~3-5 h per account) and paces the one-time relation backfill to about 1,500 connections a day.
- **`relation.new` can be delayed up to 6 hours**; see "New connection detection" in
  [ARCHITECTURE.md](ARCHITECTURE.md).
- **Account deletion:** no delete-account endpoint was found in the v2 docs. Removing an account in
  Foxaim stops all activity and detaches it from the workspace; delete it in the Unipile dashboard if needed.
- **Read receipts toward LinkedIn:** marking a conversation read in Foxaim is local, because the v2
  read-status endpoint wasn't verified.
- `GET /v2/{acc}/chats/{chat_id}` is only used as a best-effort fallback to find the other participant
  of a chat started outside Foxaim.
- The exact error type for LinkedIn's weekly invitation limit (documented as 422 `cannot_resend_yet`)
  is matched on both type and detail.
- Connection notes are capped at 300 characters (`CONNECTION_NOTE_MAX`, paid accounts; free accounts
  allow 200).
- Limits in Foxaim are conservative application safeguards, **not** LinkedIn-approved thresholds.

## Supabase

- Clients: `lib/supabase/server.ts` (RLS-bound, cookies), `lib/supabase/client.ts` (browser),
  `lib/supabase/admin.ts` (service role, server only).
- The URL and publishable key are inlined into the browser bundle via `next.config.ts` `env`, so they
  must be set at **build** time. The service-role key must never be added there.
- Auth: email + password with confirmation, magic link, password reset. Production must have email
  confirmations on and `https://<app>/auth/callback` in the redirect allow-list.
- Realtime: see [ARCHITECTURE.md](ARCHITECTURE.md#realtime).
- Rate limiting uses the `check_rate_limit` SQL function via `enforceRateLimit` (`lib/rate-limit.ts`):
  login (20/5 min per IP, 8/5 min per email), magic link, sign-up, password reset, Unibox replies
  (30/min per user), invitations, Hosted Auth, and the public API (120/min per key).

## Vercel

- Cron (`vercel.json`): `/api/cron/engine` every minute, `/api/cron/sync` hourly at `:17`. Per-minute
  crons need a Vercel Pro plan; otherwise call those endpoints from any scheduler with
  `Authorization: Bearer $CRON_SECRET`.
- `FOXAIM_APP_URL` falls back to `VERCEL_PROJECT_PRODUCTION_URL` when unset.
- Route `maxDuration`: engine 60 s, sync 300 s.
