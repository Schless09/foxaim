# Product

Foxaim is a LinkedIn outreach platform for teams (positioned as an Aimfox / HeyReach alternative).
Several people connect their own LinkedIn accounts to a shared workspace, run multi-step campaigns from
those accounts within conservative safety limits, and work all replies in one inbox.

## Users and tenancy

- A **company** contains **workspaces**. Each workspace has its own LinkedIn accounts, campaigns,
  prospects, templates, inbox and settings. One user can belong to many companies and workspaces and
  switches with the workspace switcher.
- Workspace roles (ordered): **viewer** (read only) < **member** (prospects, templates, tags, notes,
  inbox replies) < **manager** (campaigns, LinkedIn accounts, API keys, connecting MCP clients) <
  **admin** (workspace settings, team, account removal) < **owner**. Company owners and admins see every
  workspace in the company.
- Sign-up creates a user; `/onboarding` creates the first company and workspace. Teammates join through
  emailed invitations (`/invite/<token>`, valid 7 days).

## Pages

| Page | Min. role to act | What it does |
|---|---|---|
| Dashboard | viewer | Workspace overview and recent activity |
| Campaigns | manager | Create and edit campaigns: senders, schedule (timezone, days, hours), sequence steps, missing-variable policy; launch, pause, archive; manage enrolled prospects and sender assignment; banner for leads already known by a teammate with a one-click "split" |
| Prospects | member (manager to enroll) | CSV import wizard, tags, notes, add to campaigns (with a 1st-degree check), delete |
| Network | member | Every teammate's LinkedIn connections, one row per person: filter by headline, location, industry, teammate, connection date, FoxAim status; save as prospects; open a conversation |
| Unibox | member | Three-column inbox across all accounts with realtime updates; NEW CONNECTION cards; reply (through the safety gate), status (open / needs reply / archived), read state, internal notes |
| LinkedIn Accounts | manager | Connect / reconnect via Unipile Hosted Auth, pause, daily limits and sending hours, mark the workspace **primary sender**, remove (admin) |
| Templates | member | Reusable messages in folders, with spintax and variables |
| Workspaces & team | admin | Create/rename workspaces, invite members, change roles, remove members (anyone can leave a workspace themselves) |
| Settings | admin | Test mode, emergency stop (managers can turn it on), default timezone, webhook retention; personal profile |
| Settings → API keys | manager | Create/revoke API keys, see and disconnect OAuth-connected apps |
| `/docs` | public | Developer docs for the REST API and MCP server |

## Core concepts

- **Campaign sequence**: ordered steps (connection request, message, profile visit, InMail) with delays.
  Messages after a connection request wait for acceptance. `stop_on_reply` ends a prospect's sequence
  when they reply. Invitations not accepted in 30 days end that prospect's sequence.
- **Senders**: a campaign only uses the accounts explicitly selected for it. Prospects are assigned
  round robin or manually; leads already connected to a teammate go to that teammate (the primary sender
  first when it knows them).
- **Personalization**: `{{variable}}` placeholders (standard prospect fields and custom fields) and
  `{SPIN}a|b{ENDSPIN}` spintax. If a variable is empty, the prospect is skipped or a fallback is used,
  per campaign.
- **Safety**: per-account daily limits, working hours, randomized pacing and cooldowns are enforced
  centrally for every action, across all campaigns. Workspace **test mode** (on by default) simulates
  every send; **emergency stop** blocks everything.
- **New connections** are detected from several signals and shown in the Unibox, notified, and used to
  advance sequences.
- **Notifications and audit log**: in-app notifications per user; every significant change is written to
  `audit_logs`.

## Public API and MCP

Read campaigns and templates, search prospects and the team network, add prospects to campaigns and tag
them. Launching campaigns, sending messages, deleting data and team/credential management are
deliberately **not** exposed. Reference: [api.md](api.md), [mcp.md](mcp.md). The full list of what is
kept internal, and why, is `src/lib/api/internal-actions.ts`.

## Not in the product today

Based on the code (planned status unknown): billing (`companies.plan` exists but nothing reads it), write
scopes for campaigns/templates/inbox in the API (marked `later: true` in `internal-actions.ts`),
email or other channels besides LinkedIn, and read-receipt sync back to LinkedIn.
