# FoxAim MCP server

Connect Claude, Cursor, Codex and other MCP clients to FoxAim so they can look
up campaigns and add LinkedIn prospects for you.

- Endpoint: `https://<your-foxaim-domain>/mcp` (Streamable HTTP)
- Auth: a FoxAim API key (Settings → API keys), sent as `Authorization: Bearer fxa_...`
- Scopes: give the key `campaigns:read` and `prospects:write`. Tools the key has
  no scope for are hidden from the client.

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `list_campaigns` | `campaigns:read` | Lists campaigns (archived hidden by default). |
| `get_campaign` | `campaigns:read` | Status, sequence, and the personalization variables prospects need. |
| `add_prospects_to_campaign` | `prospects:write` | Adds up to 500 prospects. **Defaults to `dry_run: true`**: returns counts, problems and a message preview without saving. The assistant is instructed to show you the preview and only add for real after you confirm. |

Everything goes through the same code as the REST API ([api.md](api.md)):
deduplication by LinkedIn URL, safe retries, audit logging with the key, and
campaigns are never launched or resumed by the assistant.

## Setup

In the examples, replace `https://app.foxaim.com` with your FoxAim URL and keep
your key in the `FOXAIM_API_KEY` environment variable where the client allows it.

### Claude Code

```bash
claude mcp add --transport http foxaim https://app.foxaim.com/mcp --header "Authorization: Bearer $FOXAIM_API_KEY"
```

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "foxaim": {
      "url": "https://app.foxaim.com/mcp",
      "headers": { "Authorization": "Bearer ${env:FOXAIM_API_KEY}" }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.foxaim]
url = "https://app.foxaim.com/mcp"
bearer_token_env_var = "FOXAIM_API_KEY"
```

### Claude Desktop and other clients without header support

Bridge through `mcp-remote`, which runs locally and adds the header:

```json
{
  "mcpServers": {
    "foxaim": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://app.foxaim.com/mcp", "--header", "Authorization: Bearer ${FOXAIM_API_KEY}"],
      "env": { "FOXAIM_API_KEY": "fxa_..." }
    }
  }
}
```

One-click "Add connector" in claude.ai needs OAuth, which is not built yet.

## Example prompts

- "Which FoxAim campaigns are active?"
- "Add these 12 people from this spreadsheet to the Founders campaign. Show me a preview first."
- "What variables does the Q1 Agencies campaign need? Fill pain_point from the notes column."

## Notes

- The server is stateless: every request is authenticated with the key and
  answered as JSON, which suits serverless hosting.
- Rate limit is shared with the REST API: 120 requests per minute per key.
- Clients are identified from their User-Agent and shown as the key's "last used
  by" and as the prospect source (e.g. `api:claude-code`).
