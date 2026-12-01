/**
 * Copy-paste setup snippets shown once, right after an API key is created.
 * Client-safe (no secrets of ours, only the user's own new key).
 */
export type SetupSnippet = { id: "claude-code" | "cursor" | "codex" | "curl"; label: string; language: string; code: string; hint: string };

export function setupSnippets(baseUrl: string, key: string): SetupSnippet[] {
  const base = baseUrl.replace(/\/+$/, "");
  const mcp = `${base}/mcp`;
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      language: "bash",
      hint: "Run in your terminal.",
      code: `claude mcp add --transport http foxaim ${mcp} --header "Authorization: Bearer ${key}"`,
    },
    {
      id: "cursor",
      label: "Cursor",
      language: "json",
      hint: "Add to ~/.cursor/mcp.json.",
      code: JSON.stringify({ mcpServers: { foxaim: { url: mcp, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
    },
    {
      id: "codex",
      label: "Codex",
      language: "toml",
      hint: "Add to ~/.codex/config.toml, then set FOXAIM_API_KEY in your shell.",
      code: `# export FOXAIM_API_KEY=${key}\n[mcp_servers.foxaim]\nurl = "${mcp}"\nbearer_token_env_var = "FOXAIM_API_KEY"`,
    },
    {
      id: "curl",
      label: "REST API",
      language: "bash",
      hint: "Test the key against the REST API.",
      code: `curl -H "Authorization: Bearer ${key}" ${base}/api/v1/campaigns`,
    },
  ];
}
