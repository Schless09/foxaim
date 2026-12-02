@AGENTS.md

# Foxaim: context for AI coding agents

Multi-tenant LinkedIn outreach SaaS. Next.js 16 App Router + Supabase (Postgres/RLS/Auth/Realtime) +
Unipile API v2, deployed on Vercel. Overview in `README.md`; details in `docs/`:

- `docs/ARCHITECTURE.md`: code layout, auth, tenant isolation, sending engine, sync, public API layer, design decisions
- `docs/DATABASE.md`: tables, RLS model, SQL functions, migrations
- `docs/INTEGRATIONS.md`: Unipile endpoints, webhooks, limits; Supabase; Vercel
- `docs/DEVELOPMENT.md`: commands, env vars, tests, conventions
- `docs/DEPLOYMENT.md`: production migrations, going live, cron
- `docs/PRODUCT.md`: roles, pages, features
- `docs/api.md`, `docs/mcp.md`: **public** docs, rendered at `/docs`. Keep them user-facing; internal
  notes belong in the other files. `tests/unit/docs.test.ts` checks their headings and links.

When your change affects anything the docs describe, update them in the same commit (table in
"Keeping docs current" in `AGENTS.md`).

## Verify your work

```bash
npm test            # unit tests; DB tests skip without TEST_DATABASE_URL
npm run lint
npm run typecheck
```

`npm run test:db` needs a Postgres URL in `TEST_DATABASE_URL` (see `docs/DEVELOPMENT.md`). Run it after
any migration or RLS change.

## Invariants (tests enforce most of these)

1. **Only `src/lib/engine/executor.ts` calls LinkedIn-mutating Unipile methods**, and only after
   `claimJob` / `engine_claim_job` (the safety gate). New outbound actions become `sending_jobs`.
2. **Never resend on an unknown outcome.** Timeouts/5xx mark the job `unknown`; the reconciler decides.
   Reuse the stored `rendered_message` on retries.
3. **Tenant isolation**: server actions start with `requireWorkspace(minRole)`; pages use
   `requirePageContext`. With `createAdminClient()` (service role, bypasses RLS) always filter by
   `workspace_id`. Never import the admin client, `env()` or secrets into client components.
   New workspace-owned tables need `workspace_id`, `unique (workspace_id, id)`, composite FKs and RLS.
4. **Every server action is either an API operation or in `INTERNAL_ONLY`** (rules in `AGENTS.md`).
   Never expose launching, sending, deleting, team/credential management or safety controls without
   asking a human.
5. **Schema changes are new migrations** in `supabase/migrations/` (never edit applied ones); update
   `src/lib/db/types.ts` by hand. Production migrations are pushed manually (`docs/DEPLOYMENT.md`).
6. **Keep LinkedIn reads sparse**: Unipile v2 doesn't cache; prefer webhooks and stored data.

## Gotchas

- `src/proxy.ts` is Next 16's middleware. It skips session handling for `/api/v1`, `/mcp`,
  `/.well-known`, `/api/oauth` and `/docs`.
- `FOXAIM_SUPABASE_URL` and `FOXAIM_SUPABASE_PUBLISHABLE_KEY` are inlined into the client bundle at build
  time via `next.config.ts`; never add server secrets there.
- Default `UNIPILE_MODE=mock` and per-workspace test mode mean nothing real is sent in development.
- `linkedin_relations` is written only by the service role; workspace viewers can read it.
