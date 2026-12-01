import { describe, expect, it } from "vitest";
import { setupSnippets } from "@/lib/api/setup-snippets";

const KEY = "fxa_" + "s".repeat(43);

describe("setupSnippets", () => {
  const snippets = setupSnippets("https://app.foxaim.com/", KEY);
  const byId = Object.fromEntries(snippets.map((s) => [s.id, s.code]));

  it("covers each client and embeds the MCP URL without double slashes", () => {
    expect(snippets.map((s) => s.id)).toEqual(["claude-code", "cursor", "codex", "curl"]);
    expect(byId["claude-code"]).toBe(`claude mcp add --transport http foxaim https://app.foxaim.com/mcp --header "Authorization: Bearer ${KEY}"`);
    expect(byId.curl).toContain("https://app.foxaim.com/api/v1/campaigns");
  });

  it("produces valid Cursor JSON", () => {
    expect(JSON.parse(byId.cursor)).toEqual({ mcpServers: { foxaim: { url: "https://app.foxaim.com/mcp", headers: { Authorization: `Bearer ${KEY}` } } } });
  });

  it("keeps the key out of the Codex config itself", () => {
    const config = byId.codex.split("\n").filter((l) => !l.startsWith("#")).join("\n");
    expect(config).not.toContain(KEY);
    expect(config).toContain('bearer_token_env_var = "FOXAIM_API_KEY"');
  });
});
