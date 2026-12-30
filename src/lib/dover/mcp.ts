import "server-only";
/**
 * Calls tools on Dover's MCP server with the workspace's OAuth token. One MCP
 * session per `withDover` call; results are the tools' JSON.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DOVER_MCP_URL, doverAccessToken, markDoverError } from "./oauth";

export type DoverCall = <T = Record<string, unknown>>(tool: string, args: Record<string, unknown>) => Promise<T>;

export class DoverNotConnected extends Error {}

/** Parses a tool result: structured content, else the first text block as JSON (or as { text }). */
export function toolJson(result: { structuredContent?: unknown; content?: unknown; isError?: boolean }): Record<string, unknown> {
  const texts = (Array.isArray(result.content) ? result.content : []).filter((c): c is { type: "text"; text: string } => !!c && (c as { type?: string }).type === "text").map((c) => c.text);
  if (result.isError) throw new Error((texts.join(" ") || "Dover returned an error").slice(0, 400));
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent as Record<string, unknown>;
  const t = texts.join("\n").trim();
  if (!t) return {};
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { text: t };
  }
}

export async function withDover<R>(workspaceId: string, fn: (call: DoverCall) => Promise<R>): Promise<R> {
  const token = await doverAccessToken(workspaceId);
  if (!token) throw new DoverNotConnected("Dover isn't connected for this workspace");
  const client = new Client({ name: "recruitcha-gtm", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(DOVER_MCP_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  try {
    await client.connect(transport);
    const call: DoverCall = async <T,>(tool: string, args: Record<string, unknown>) =>
      toolJson((await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 30_000 })) as { structuredContent?: unknown; content?: unknown; isError?: boolean }) as T;
    const r = await fn(call);
    await markDoverError(workspaceId, null);
    return r;
  } catch (err) {
    const e = (err as Error).message.includes("insufficient_scope") ? new Error("FoxAim's Dover connection is missing a permission. Reconnect Dover in Settings.") : (err as Error);
    await markDoverError(workspaceId, e.message);
    throw e;
  } finally {
    await client.close().catch(() => undefined);
  }
}
