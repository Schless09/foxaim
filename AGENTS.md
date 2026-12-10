<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Public API and MCP

Every feature is either available to API clients and AI assistants or deliberately kept internal. `tests/unit/api-coverage.test.ts` fails until each server action is one or the other.

When you add or change a server action (`"use server"` files):

1. Decide whether API clients and AI assistants should be able to do it.
   - **Expose it:** add an operation to `src/lib/api/operations.ts` with a name, a description written for both developers and AI assistants, an input schema (no transforms: it's published as JSON Schema), the narrowest scope, honest `annotations` (anything that can cause LinkedIn outreach gets `openWorldHint: true`) and the action's name in `covers`. Put the logic in a shared function that both the action and the operation call, scope every query to the workspace (the API uses the service-role client), and audit writes with `apiKeyId`/`oauthGrantId`.
   - **Keep it internal:** add it to `INTERNAL_ONLY` in `src/lib/api/internal-actions.ts` with a one-line reason. Use `later: true` if it should be exposed once a scope or review flow exists.
2. The REST endpoint, MCP tool and OpenAPI entry are generated from the operation. Never add files under `src/app/api/v1/` for operations.
3. Document new operations in `docs/api.md` (`METHOD /path`) and `docs/mcp.md` (tool name in backticks). The coverage test checks both.
4. Never expose without asking a human: launching campaigns, sending messages, deleting data, team or credential management, or safety controls (emergency stop, limits).
5. A new scope needs a migration (the scope check constraints on `api_keys` and `oauth_grants`, and the list in `oauth_create_auth_code`), plus `API_KEY_SCOPES` and the scope text in Settings → API keys and on the consent page.

## RecruiterBrain

RecruiterBrain is the engine that reads everything known about a person and decides what to do with them (pitch, check in, ask for referrals, wait, skip), on campaign steps and on LinkedIn replies (respond now plus a future action). Call it RecruiterBrain in code, UI text, logs and docs. Read `notes/recruiter-brain.md` before changing it: it maps the code, the stored names (`ai_mode = 'smart'`, `outreach_decisions`, `reply_plans`) and the rules.
