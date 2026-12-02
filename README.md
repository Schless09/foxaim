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
- **Team network**: every teammate's LinkedIn connections in one searchable list; leads someone already
  knows can be routed to a message-only campaign sent by that teammate (with a workspace **primary sender**)
- Public REST API, MCP server (OAuth or API key) and OpenAPI spec, all generated from one operations registry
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

With `UNIPILE_MODE=mock` (the default), Hosted Auth, profile lookups and sends are served by an
in-memory mock, so you can click through the whole product without a Unipile key. New workspaces also
start in **test mode**, which simulates every LinkedIn action even when Unipile is live.

## Documentation

| Document | Contents |
|---|---|
| [CLAUDE.md](CLAUDE.md) / [AGENTS.md](AGENTS.md) | Rules and orientation for AI coding agents (read these before changing code) |
| [docs/PRODUCT.md](docs/PRODUCT.md) | Users, roles, pages and what each feature does |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Code layout, tenant isolation, sending engine, sync, public API layer, design decisions |
| [docs/DATABASE.md](docs/DATABASE.md) | Tables, relationships, RLS model, SQL functions, migrations |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | Unipile v2 (endpoints, webhooks, limits), Supabase, Vercel |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Commands, environment variables, testing, conventions |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Dev vs prod, production migrations, going live, cron |
| [docs/api.md](docs/api.md) | **Public** REST API reference (published at `/docs/api`) |
| [docs/mcp.md](docs/mcp.md) | **Public** MCP server guide (published at `/docs/mcp`) |

`docs/api.md` and `docs/mcp.md` are rendered at build time into the public site at `/docs`; the
other files in `docs/` are internal and are not published.
