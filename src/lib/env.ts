import "server-only";
import { z } from "zod";

/**
 * Server-side environment. Never import from client components: secrets such as
 * the Supabase service-role key and Unipile API key must stay on the server.
 */
const schema = z.object({
  FOXAIM_SUPABASE_URL: z.string().url(),
  FOXAIM_SUPABASE_PUBLISHABLE_KEY: z.string().min(10),
  FOXAIM_SUPABASE_SERVICE_ROLE_KEY: z.string().min(10),
  NEXT_PUBLIC_APP_URL: z.string().url().default("http://localhost:3000"),
  UNIPILE_API_URL: z.string().url().default("https://api.unipile.com/v2"),
  FOXAIM_UNIPILE_API_KEY: z.string().optional(),
  /** Secret returned by Unipile when the webhook endpoint is created (HMAC key). */
  UNIPILE_WEBHOOK_SECRET: z.string().optional(),
  /** "live" talks to Unipile; "mock" never makes network calls (dev/staging/tests). */
  UNIPILE_MODE: z.enum(["live", "mock"]).default("mock"),
  CRON_SECRET: z.string().min(16).optional(),
  /** Used to sign hosted-auth state values. */
  APP_SECRET: z.string().min(32).optional(),
});

let cached: z.infer<typeof schema> | null = null;

export function env() {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  if (parsed.data.UNIPILE_MODE === "live" && !parsed.data.FOXAIM_UNIPILE_API_KEY) {
    throw new Error("FOXAIM_UNIPILE_API_KEY is required when UNIPILE_MODE=live");
  }
  cached = parsed.data;
  return cached;
}

export function appUrl(path = "") {
  return new URL(path, env().NEXT_PUBLIC_APP_URL).toString();
}
