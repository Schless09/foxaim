import "server-only";
import { z } from "zod";
import { requireApiKey } from "./auth";
import { ApiError, validationError } from "./http";
import { matchOperation, pathParams, type Operation } from "./operations";

/** The underlying type of a field, looking through optional/nullable/default wrappers. */
function baseType(schema: unknown): string | undefined {
  let s = schema as { _zod?: { def: { type: string; innerType?: unknown } } } | undefined;
  for (let i = 0; i < 5 && s?._zod; i++) {
    const def = s._zod.def;
    if (["optional", "nullable", "default", "prefault"].includes(def.type) && def.innerType) s = def.innerType as typeof s;
    else return def.type;
  }
  return s?._zod?.def.type;
}

/** Query strings are strings; convert the ones the schema declares as boolean/number. */
export function coerceQuery(schema: z.ZodObject, params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of params) {
    const t = baseType(schema.shape[k]);
    if (t === "boolean") out[k] = v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : v;
    else if (t === "number" && v.trim() !== "" && !Number.isNaN(Number(v))) out[k] = Number(v);
    else if (t === "array") out[k] = params.getAll(k);
    else out[k] = v;
  }
  return out;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "validation_error", "Request body must be a JSON object");
}

/** Resolves, authenticates, validates and runs one REST call. */
export async function handleRest(request: Request, segments: string[]): Promise<Response> {
  const match = matchOperation(request.method, segments);
  if (!match.op) {
    if (match.methodMismatch) throw new ApiError(405, "method_not_allowed", `${request.method} is not supported here`);
    throw new ApiError(404, "not_found", "No such endpoint. See /api/v1/openapi.json");
  }
  const op: Operation = match.op;
  const ctx = await requireApiKey(request, op.scope ? [op.scope] : []);

  const fromRequest = request.method === "GET" || request.method === "DELETE"
    ? coerceQuery(op.input, new URL(request.url).searchParams)
    : await readJson(request);
  // Path params always win over body/query values with the same name.
  const params = Object.fromEntries(pathParams(op.path).map((p) => [p, decodeURIComponent(match.params[p])]));
  const raw = { ...(op.rest?.defaults ?? {}), ...fromRequest, ...params };

  const parsed = op.input.safeParse(raw);
  if (!parsed.success) throw validationError(parsed.error);
  const result = await op.handler(ctx, parsed.data);
  return Response.json(result, { status: op.rest?.status?.(parsed.data) ?? 200 });
}
