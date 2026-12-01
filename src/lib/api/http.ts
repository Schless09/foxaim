/**
 * Request/response helpers for the public API (/api/v1) and the MCP server.
 * Pure: no database or Next.js imports, so it is unit-testable.
 */
import { z } from "zod";
import type { ApiKeyScope } from "@/lib/db/types";

export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "insufficient_scope"
  | "rate_limited"
  | "validation_error"
  | "not_found"
  | "conflict"
  | "internal_error";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode | string,
    message: string,
    public readonly details?: unknown,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const unauthorized = () =>
  new ApiError(401, "unauthorized", "Missing or invalid API key. Send it as 'Authorization: Bearer fxa_...'.", undefined, {
    "WWW-Authenticate": 'Bearer realm="foxaim"',
  });

export const insufficientScope = (scope: ApiKeyScope) =>
  new ApiError(403, "insufficient_scope", `This API key is missing the '${scope}' scope.`, { required_scope: scope });

export const rateLimited = (retryAfterSeconds: number) =>
  new ApiError(429, "rate_limited", "Too many requests. Slow down and retry shortly.", undefined, { "Retry-After": String(retryAfterSeconds) });

/** API keys (fxa_) and OAuth access tokens (fxat_). */
const KEY_RE = /^(fxa_|fxat_)[A-Za-z0-9_-]{43}$/;

/** Reads the API key or OAuth access token from `Authorization: Bearer <key>` or `X-API-Key: <key>`. */
export function extractApiKey(headers: Headers): string | null {
  const auth = headers.get("authorization")?.trim();
  const bearer = auth && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "").trim() : null;
  const key = bearer || headers.get("x-api-key")?.trim() || null;
  return key && KEY_RE.test(key) ? key : null;
}

const CLIENT_PATTERNS: [RegExp, string][] = [
  [/claude[- ]?code/i, "claude-code"],
  [/claude/i, "claude"],
  [/cursor/i, "cursor"],
  [/codex/i, "codex"],
  [/windsurf/i, "windsurf"],
  [/zapier/i, "zapier"],
  [/make\.com|integromat/i, "make"],
  [/n8n/i, "n8n"],
  [/^curl\//i, "curl"],
  [/python-requests|httpx|aiohttp/i, "python"],
  [/node-fetch|undici|axios|^node/i, "node"],
];

/**
 * Best-effort label for the calling client, for "last used by" and audit logs.
 * An explicit `X-FoxAim-Client` header (or the MCP clientInfo name) wins.
 */
export function detectClient(headers: Headers, explicit?: string | null): string {
  const raw = (explicit || headers.get("x-foxaim-client") || "").trim();
  if (raw) return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 64) || "unknown";
  const ua = headers.get("user-agent") ?? "";
  for (const [re, name] of CLIENT_PATTERNS) if (re.test(ua)) return name;
  return ua ? "other" : "unknown";
}

export function errorBody(e: ApiError) {
  return { error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
}

/** Converts a Zod error into a 400 with per-field issues an agent can act on. */
export function validationError(err: z.ZodError) {
  return new ApiError(
    400,
    "validation_error",
    err.issues[0] ? `${err.issues[0].path.join(".") || "body"}: ${err.issues[0].message}` : "Invalid request",
    err.issues.slice(0, 50).map((i) => ({ path: i.path.join("."), message: i.message })),
  );
}

/** Parses a JSON body against a schema, mapping failures to ApiErrors. */
export async function parseJson<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "validation_error", "Request body must be valid JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw validationError(parsed.error);
  return parsed.data;
}
