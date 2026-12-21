# Recruitcha GTM MCP server

Connect Claude, Cursor, Codex and other MCP clients to Recruitcha GTM so they can look
up campaigns and add LinkedIn prospects for you.

- Endpoint: `https://gtm.recruitcha.com/mcp` (Streamable HTTP)
- Auth, either:
  - **OAuth ("Connect")**: add the URL as a connector and sign in to Recruitcha GTM when
    the client asks. No key to copy. Works in claude.ai, Claude Desktop, Claude
    Code, Cursor and any client that supports MCP OAuth.
  - **API key**: create one in Settings → API keys and send it as
    `Authorization: Bearer fxa_...`. Good for scripts and clients without OAuth.
- Scopes: `campaigns:read`, `campaigns:write`, `prospects:read` and `prospects:write`. Tools the
  connection has no scope for are hidden from the client.

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `list_campaigns` | `campaigns:read` | Lists campaigns (archived hidden by default), optionally only recruiting or business development ones. |
| `get_campaign` | `campaigns:read` | Status, sequence, and the personalization variables prospects need. |
| `create_campaign` | `campaigns:write` | Creates a **draft** campaign (recruiting or business development), optionally with its sequence. It never launches: you review it, add senders and launch it in the app. |
| `save_campaign_steps` | `campaigns:write` | Replaces a draft campaign's sequence and triggers. **Defaults to `dry_run: true`**: validates and previews every step for a sample prospect without saving. Launched campaigns are refused; edit those in the app. |
| `add_prospects_to_campaign` | `prospects:write` | Adds up to 500 prospects. **Defaults to `dry_run: true`**: returns counts, problems, a message preview and which leads are already 1st-degree connections of a teammate or were contacted recently by another account, without saving. The assistant is instructed to show you the preview, offer to move already-connected leads into a separate message campaign sent by the teammate who knows them, and only add for real after you confirm. |
| `find_prospects` | `prospects:read` | Looks people up by LinkedIn URL, name, company, campaign or tag, with their tags and campaign status. Handy for "is this person already in a campaign?" |
| `find_connections` | `prospects:read` | Searches the team's whole LinkedIn network: who knows whom, title and company (from the headline, matched to company data with size, funding stage and industries), location, industry, when they connected, and whether they're already in Recruitcha GTM. Can narrow to companies with recent Bay Area tech layoffs. Handy for "who do we know at Acme?", "which sales leaders do we know at Series A startups?" or "which engineers do we know at companies that just cut jobs?" |
| `tag_prospects` | `prospects:write` | Adds tags to existing prospects by id or LinkedIn URL. |
| `set_prospect_emails` | `prospects:write` | Stores email addresses on existing prospects; resumes leads waiting on an "Add to Instantly" step. |
| `list_templates` | `campaigns:read` | Lists saved message templates. |
| `whoami` | any | Shows which workspace and permissions the connection has. |

Everything goes through the same code as the [REST API](api.md):
deduplication by LinkedIn URL, safe retries, audit logging with the key, and
campaigns are never launched or resumed by the assistant.

## Setup with OAuth (recommended)

### claude.ai and Claude Desktop

Settings → Connectors → Add custom connector, enter `https://gtm.recruitcha.com/mcp`,
then click Connect. Recruitcha GTM asks you to sign in, choose a workspace and allow
access. You need the manager role in that workspace.

### Claude Code, Cursor and other clients

Add the server with just its URL. The client opens your browser to connect:

```bash
claude mcp add --transport http foxaim https://gtm.recruitcha.com/mcp
```

Cursor: `{ "mcpServers": { "foxaim": { "url": "https://gtm.recruitcha.com/mcp" } } }`

Connected apps appear in Settings → API keys, where you can disconnect them.

### How the OAuth flow works

| Step | Endpoint |
|---|---|
| Client calls `/mcp` without a token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=...` | `/mcp` |
| Discovers the authorization server (RFC 9728, RFC 8414) | `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` |
| Registers itself (RFC 7591) | `POST /api/oauth/register` |
| Sends the user to sign in and approve, with PKCE (S256 only) | `/oauth/authorize` |
| Exchanges the code, later refreshes | `POST /api/oauth/token` |
| Disconnects | `POST /api/oauth/revoke` or Settings |

Access tokens (`fxat_...`) last 1 hour. Refresh tokens last 60 days and are
replaced on every use; reusing an old one disconnects the app. A connection
stops working if the user loses the manager role.

## Setup with an API key

In the examples, keep
your key in the `FOXAIM_API_KEY` environment variable where the client allows it.

### Claude Code

```bash
claude mcp add --transport http foxaim https://gtm.recruitcha.com/mcp --header "Authorization: Bearer $FOXAIM_API_KEY"
```

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "foxaim": {
      "url": "https://gtm.recruitcha.com/mcp",
      "headers": { "Authorization": "Bearer ${env:FOXAIM_API_KEY}" }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.foxaim]
url = "https://gtm.recruitcha.com/mcp"
bearer_token_env_var = "FOXAIM_API_KEY"
```

### Claude Desktop and other clients without header support

Bridge through `mcp-remote`, which runs locally and adds the header:

```json
{
  "mcpServers": {
    "foxaim": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://gtm.recruitcha.com/mcp", "--header", "Authorization: Bearer ${FOXAIM_API_KEY}"],
      "env": { "FOXAIM_API_KEY": "fxa_..." }
    }
  }
}
```


## Example prompts

- "Which Recruitcha GTM campaigns are active?"
- "Add these 12 people from this spreadsheet to the Founders campaign. Show me a preview first."
- "What variables does the Q1 Agencies campaign need? Fill pain_point from the notes column."
- "Who on the team knows someone at Stripe? Add the VPs to the Founders campaign."
- "Add these leads to Founders. Anyone we're already connected to should get a direct message from whoever knows them instead."

## Notes

- The server is stateless: every request is authenticated with the key and
  answered as JSON, which suits serverless hosting.
- Rate limit is shared with the REST API: 120 requests per minute per key.
- Clients are identified from their User-Agent and shown as the key's "last used
  by" and as the prospect source (e.g. `api:claude-code`).
