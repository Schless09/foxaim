import "server-only";
import { z } from "zod";
import { API_KEY_SCOPES } from "@/lib/db/types";
import { OPERATIONS, pathParams } from "./operations";

type JsonSchema = { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; description?: string; [k: string]: unknown };

const errorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: { code: { type: "string" }, message: { type: "string" }, details: {} },
      required: ["code", "message"],
    },
  },
  required: ["error"],
};

/** OpenAPI 3.1 document generated from the operations registry. */
export function buildOpenApi(baseUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPERATIONS) {
    const schema = z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
    delete schema.$schema;
    const props = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    const inPath = pathParams(op.path);
    const parameters = inPath.map((name) => ({ name, in: "path", required: true, schema: { type: "string" }, description: props[name]?.description }));
    let requestBody: unknown;

    if (op.method === "GET" || op.method === "DELETE") {
      for (const [name, s] of Object.entries(props)) {
        if (inPath.includes(name)) continue;
        parameters.push({ name, in: "query", required: required.has(name), schema: { ...s, description: undefined } as never, description: s.description });
      }
    } else {
      const body: JsonSchema = { ...schema, properties: Object.fromEntries(Object.entries(props).filter(([k]) => !inPath.includes(k))) };
      body.required = (schema.required ?? []).filter((r) => !inPath.includes(r));
      if (!body.required.length) delete body.required;
      requestBody = { required: true, content: { "application/json": { schema: body } } };
    }

    const ok = String(op.method === "POST" && op.rest?.status ? 201 : 200);
    (paths[op.path] ??= {})[op.method.toLowerCase()] = {
      operationId: op.name,
      summary: op.title,
      description: op.description,
      ...(op.scope ? { "x-required-scope": op.scope } : {}),
      ...(op.mcp === false ? {} : { "x-mcp-tool": op.name }),
      parameters,
      ...(requestBody ? { requestBody } : {}),
      responses: {
        [ok]: { description: "Success", content: { "application/json": { schema: { type: "object" } } } },
        ...(ok === "201" ? { "200": { description: "Dry run: nothing was saved", content: { "application/json": { schema: { type: "object" } } } } } : {}),
        "400": { $ref: "#/components/responses/Error" },
        "401": { $ref: "#/components/responses/Error" },
        "403": { $ref: "#/components/responses/Error" },
        "404": { $ref: "#/components/responses/Error" },
        "429": { $ref: "#/components/responses/Error" },
      },
      security: [{ bearer: [] }],
    };
  }

  const base = baseUrl.replace(/\/+$/, "");
  return {
    openapi: "3.1.0",
    info: {
      title: "Recruitcha GTM API",
      version: "1.0.0",
      description: `Read campaigns and add LinkedIn prospects to them. Guide: ${base}/docs/api. Every operation is also an MCP tool at ${base}/mcp.`,
    },
    servers: [{ url: `${base}/api/v1` }],
    paths,
    components: {
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description: `API key (fxa_...) from Settings → API keys, or an OAuth access token (fxat_...). Scopes: ${API_KEY_SCOPES.join(", ")}.`,
        },
      },
      responses: { Error: { description: "Error", content: { "application/json": { schema: errorSchema } } } },
    },
  };
}
