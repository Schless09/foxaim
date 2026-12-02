# Deployment

Production runs on **Vercel** with the hosted Supabase project `hkkofkslnulzzuurpoml`. Development uses
a local Supabase; the two never share data.

## Dev vs prod

| | Development | Production |
|---|---|---|
| Database | Local Supabase (`npm run db:start`) | Hosted project `hkkofkslnulzzuurpoml` |
| `FOXAIM_SUPABASE_*` | `.env.local`, written by `npm run db:env` | Vercel project environment variables |
| Email | Mailpit (local inbox) | Supabase SMTP settings |
| Unipile | `UNIPILE_MODE=mock` by default | `UNIPILE_MODE=live` |

## Database migrations

Schema changes go **local first, then prod**:

1. `npm run db:new add_something`, write the SQL, then `npm run db:reset` to test it locally
   (and `npm run test:db`).
2. Commit the migration with the code that needs it.
3. Before (or as) that code deploys, apply it to production. One-time setup: `npx supabase login`, then
   `npm run db:link:prod`. After that, each time: `npm run db:push:prod` (it shows the pending
   migrations and asks before applying).

There is no automated migration step in the Vercel build: pushing migrations is manual.

> **Historical, first push only:** the hosted schema was originally applied by hand. If
> `npx supabase migration list --linked` shows an empty *Remote* column while the tables exist, mark the
> already-applied migrations with
> `npx supabase migration repair --linked --status applied <version> ...`. Which versions to list depends
> on what was applied by hand (originally `20261201000001` to `20261201000006`); check before running it.

## Going live

1. Set `UNIPILE_MODE=live`, `FOXAIM_UNIPILE_API_KEY`, `CRON_SECRET` and `FOXAIM_APP_URL` (e.g.
   `https://foxaim.vercel.app`; OAuth discovery for MCP clients, invites and email links are built from
   it; on Vercel it falls back to the production domain when unset). The Supabase URL and publishable key
   must be present at build time.
2. Register the application-wide webhook once (platform operator, not per tenant):
   ```bash
   FOXAIM_UNIPILE_API_KEY=... FOXAIM_APP_URL=https://your.app npm run unipile:webhook
   ```
   Store the printed secret as `UNIPILE_WEBHOOK_SECRET`. In live mode, unsigned webhooks are rejected.
3. Deploy to Vercel. `vercel.json` schedules `/api/cron/engine` every minute and `/api/cron/sync` hourly.
   Per-minute crons need a Vercel Pro plan. Otherwise, call those endpoints from any scheduler (for
   example Supabase `pg_cron` + `pg_net`) with `Authorization: Bearer $CRON_SECRET`.
4. In Supabase Auth, enable email confirmations and add `https://your.app/auth/callback` to the redirect
   URLs.
5. In each workspace, an admin turns off **Test mode** in Settings.

## Security headers

`next.config.ts` sets `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and a restrictive `Permissions-Policy` on all routes,
and disables `X-Powered-By`.

## Operational controls

- **Emergency stop** (Settings): blocks every outbound action in the workspace via the safety gate.
  Managers can turn it on; only admins can turn it off.
- **Test mode** (Settings, admin): simulate all sends.
- **Account pause** (Accounts, manager) and per-account daily limits.
- Logs are structured JSON lines from `src/lib/logger.ts` (Vercel function logs); `engine.tick` and
  `sync.periodic` summaries are logged each run.
