# Development

Setup is in the [README quick start](../README.md#quick-start). This page covers day-to-day work.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Next dev server on http://localhost:3000 |
| `npm run db:start` / `db:stop` | Start / stop local Supabase in Docker (data kept until `db:reset`) |
| `npm run db:env` | Write the local Supabase URL and keys into `.env.local`; backs up a hosted URL to `.env.local.backup` first |
| `npm run db:reset` | Wipe the local database and re-apply every migration |
| `npm run db:new <name>` | Create a new migration file in `supabase/migrations/` |
| `npm test` | Vitest: unit tests (DB tests are skipped without `TEST_DATABASE_URL`) |
| `npm run test:db` | Postgres integration tests (see below) |
| `npm run lint` | ESLint |
| `npm run typecheck` | `next typegen && tsc --noEmit` |
| `npm run build` | Production build (needs the Supabase URL and publishable key set) |
| `npm run unipile:webhook` | Platform operator only: register the Unipile webhook ([DEPLOYMENT.md](DEPLOYMENT.md)) |

Local tools while Supabase is running: Studio at http://127.0.0.1:54323, Mailpit (all auth email) at
http://127.0.0.1:54324. Local ports come from `supabase/config.toml` (API 54321, DB 54322).

## Environment variables

Validated by zod in `src/lib/env.ts`; template in `.env.example`. Empty values (`KEY=`) count as unset.

| Variable | Required | Notes |
|---|---|---|
| `FOXAIM_SUPABASE_URL` | yes | Also inlined into the browser bundle at build time |
| `FOXAIM_SUPABASE_PUBLISHABLE_KEY` | yes | `sb_publishable_...`; also inlined into the browser bundle |
| `FOXAIM_SUPABASE_SERVICE_ROLE_KEY` | yes | Server only. Engine, webhooks, cron, public API |
| `FOXAIM_APP_URL` | no | Public base URL for OAuth metadata, invites and email links. Falls back to `NEXT_PUBLIC_APP_URL` (legacy name), then Vercel's production domain, then `http://localhost:3000` |
| `UNIPILE_MODE` | no | `mock` (default) or `live` |
| `UNIPILE_API_URL` | no | Default `https://api.unipile.com/v2` |
| `FOXAIM_UNIPILE_API_KEY` | in live mode | |
| `UNIPILE_WEBHOOK_SECRET` | in live mode | Webhooks are rejected without it in live mode |
| `CRON_SECRET` | in production | ≥16 chars. Without it cron routes are open outside production and closed in production |
| `APP_SECRET` | no | ≥32 chars if set |
| `TEST_DATABASE_URL` | for `test:db` | |

`next dev` warns if `FOXAIM_SUPABASE_URL` is not localhost, because that is usually production.

## Testing

- **Unit tests** (`tests/unit/`): spintax, personalization, CSV, assignment, Unipile client and
  signatures, API (auth, REST, MCP, OpenAPI coverage), OAuth, docs rendering, env, team connections, and
  **architecture rules**. `server-only` is stubbed (`tests/stubs/server-only.ts`); a fake Supabase client
  lives in `tests/stubs/fake-supabase.ts`.
- **DB tests** (`tests/db/`): RLS isolation and role escalation, safety gate concurrency, sync dedupe,
  API keys, OAuth. `npm run test:db` creates a throwaway database per file on `TEST_DATABASE_URL`, applies
  `supabase/tests/supabase_shim.sql` (stand-ins for Supabase roles, `auth.users`, `auth.uid()`) and every
  migration, then runs as real `authenticated` users with RLS. Files run serially.
  Default URL: `postgres://postgres@localhost:54329/postgres`; set `TEST_DATABASE_URL` to use another.

Guard-rail tests to know about before changing code:

| Test | Fails when |
|---|---|
| `tests/unit/architecture.test.ts` | Anything but the executor calls LinkedIn-mutating Unipile methods; the executor acts without claiming through the safety gate; the service-role client or secrets reach a client component; a server-only module lacks `import "server-only"` |
| `tests/unit/api-coverage.test.ts` | A server action is neither covered by an operation nor in `INTERNAL_ONLY`; an operation is missing from `docs/api.md` or `docs/mcp.md` |
| `tests/unit/docs-coverage.test.ts` | A migration, table, env var, npm script, app page, cron job or `src/lib` module isn't mentioned in the internal docs, or a doc links to a missing file (see "Keeping docs current" in `AGENTS.md`) |
| `tests/unit/docs.test.ts` | The public docs (`docs/api.md`, `docs/mcp.md`) have broken headings or links, or render raw HTML |

## Conventions

- **Next.js 16**: this version differs from older training data. `src/proxy.ts` replaces
  `middleware.ts`. Read `node_modules/next/dist/docs/` before using unfamiliar APIs (see `AGENTS.md`).
- **Server actions** are defined with the `action(schema, fn)` wrapper in `src/lib/actions.ts` and must
  start with `requireWorkspace(minRole)`. Throw `UserFacingError` for messages safe to show users.
  Pages use `requirePageContext(minRole)`.
- **Supabase clients**: use the RLS-bound server client by default. Use `createAdminClient()` only after
  authorization or in background jobs, and always filter by `workspace_id`.
- **Outbound LinkedIn actions** only via `sending_jobs` + the executor. Never call Unipile send methods
  elsewhere.
- **Public API**: follow "Public API and MCP" in `AGENTS.md` whenever you add or change a server action.
- **Schema changes**: new migration file (never edit an applied one), update `src/lib/db/types.ts`,
  test with `db:reset` and `test:db`.
- UI uses shadcn components (`components.json`, `src/components/ui`), Tailwind 4, `sonner` toasts,
  `react-hook-form` + zod.
- Logging: `src/lib/logger.ts` (structured `event.name` + fields).
