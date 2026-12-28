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
  /** Public base URL. Used for OAuth discovery, invite and email links. See defaultAppUrl(). */
  FOXAIM_APP_URL: z.string().url(),
  UNIPILE_API_URL: z.string().url().default("https://api.unipile.com/v2"),
  FOXAIM_UNIPILE_API_KEY: z.string().optional(),
  /** Secret returned by Unipile when the webhook endpoint is created (HMAC key). */
  UNIPILE_WEBHOOK_SECRET: z.string().optional(),
  /** "live" talks to Unipile; "mock" never makes network calls (dev/staging/tests). */
  UNIPILE_MODE: z.enum(["live", "mock"]).default("mock"),
  CRON_SECRET: z.string().min(16).optional(),
  /** Gemini API key: the default (cheapest) reply classifier. */
  GEMINI_API_KEY: z.string().optional(),
  /** Claude API key: reply classifier, or the backup when Gemini fails. */
  ANTHROPIC_API_KEY: z.string().optional(),
  /**
   * Reply classifier: "gemini", "claude", "mock" (keyword rules, dev only) or "off".
   * Default: gemini with GEMINI_API_KEY, else claude with ANTHROPIC_API_KEY, else mock in Unipile mock mode, else off.
   */
  FOXAIM_REPLY_CLASSIFIER: z.enum(["gemini", "claude", "mock", "off"]).optional(),
  /** Model(s) for the primary classifier; for Gemini, a comma-separated list tried in order. */
  FOXAIM_CLASSIFIER_MODEL: z.string().optional(),
  /** OpenAI API key: writes AI-drafted messages. */
  OPENAI_API_KEY: z.string().optional(),
  /** Drafter: "openai", "mock" (fixed text, dev only) or "off". Default: openai with a key, mock in Unipile mock mode, else off. */
  FOXAIM_DRAFTER: z.enum(["openai", "mock", "off"]).optional(),
  /** Model that writes drafts (default gpt-6.1-terra). */
  FOXAIM_DRAFT_MODEL: z.string().optional(),
  /** Model for company research (web search). Defaults to the draft model. */
  FOXAIM_RESEARCH_MODEL: z.string().optional(),
  /** Gemini model(s) for company research, comma-separated, tried in order. */
  FOXAIM_RESEARCH_GEMINI_MODEL: z.string().optional(),
  /** Gemini model(s) for MpcBrain candidate profiles, comma-separated, tried in order. */
  FOXAIM_MPC_PROFILE_MODEL: z.string().optional(),
  /** Match judge models, comma separated, first that answers wins. */
  FOXAIM_MPC_JUDGE_MODEL: z.string().optional(),
  /** Daily Gemini spend cap for the match judge, per workspace, in USD (default 2). */
  FOXAIM_MPC_JUDGE_DAILY_USD: z.coerce.number().min(0).optional(),
  /** "off" stops sharing company research with Wilbur (jobo_companies funding, recent rounds in funding_events). */
  FOXAIM_WILBUR_SHARE: z.enum(["on", "off"]).optional(),
  /**
   * HarvestAPI key (api.harvest-api.com): reads a full LinkedIn profile when no
   * Unipile read is on record and the sender's daily limit has no room. Optional.
   */
  HARVEST_API_KEY: z.string().optional(),
  /** Fathom API key (api.fathom.ai): MpcBrain pulls interview calls and transcripts. Optional. */
  FATHOM_API_KEY: z.string().optional(),
  /** Same as FATHOM_API_KEY (the name it has on Vercel); either works. */
  RECRUITCHA_FATHOM_API_KEY: z.string().optional(),
  /** Used to sign hosted-auth state values. */
  APP_SECRET: z.string().min(32).optional(),
  /**
   * Wilbur company warehouse (a separate Supabase project), read by the
   * company sync. Optional: without it the Network page still parses
   * headlines but has no company size or funding data. Read-only access is
   * enough; Recruitcha GTM never writes to Wilbur.
   */
  WILBUR_SUPABASE_URL: z.string().url().optional(),
  WILBUR_SUPABASE_SECRET_KEY: z.string().min(10).optional(),
  /**
   * Slack: hand-offs waiting for approval are posted to one channel. Preferred:
   * a bot token (xoxb-, scope chat:write, bot invited to the channel) and the
   * channel name or ID. Fallback: an incoming webhook URL. Optional: without
   * either, hand-offs only show in the app.
   */
  SLACK_BOT_TOKEN: z.string().optional(), // checked when posting, so a bad value never breaks the app
  SLACK_UNIBOX_CHANNEL: z.string().min(1).default("#unibox"),
  SLACK_UNIBOX_WEBHOOK_URL: z.string().url().optional(),
  SLACK_SIGNING_SECRET: z.string().optional(), // Slack app → Basic Information; enables Approve/Dismiss buttons in Slack
  /**
   * Post-call scorecards (lib/scorecards). The Slack user ID of the recruiter who gets a card after
   * each Fathom call; unset turns the feature off. Needs SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET.
   */
  SCORECARD_SLACK_USER_ID: z.string().optional(),
  /** That recruiter's own Slack token (xoxp-, chat:write), so approved write-ups are posted as them. Without it, the bot posts. */
  SCORECARD_SLACK_USER_TOKEN: z.string().optional(),
  /** Signing secret (whsec_...) of a Fathom webhook registered by hand. Unset: FoxAim registers its own (lib/fathom/webhook.ts). */
  FATHOM_WEBHOOK_SECRET: z.string().optional(),
  // Aimfox API keys are read by name from the hand-off step (any *AIMFOX_API_KEY variable), see lib/handoffs.
  /**
   * Instantly: API keys are read by name (any INSTANTLY*_API_KEY variable), see lib/instantly.
   * This secret is sent by Instantly as `Authorization: Bearer <secret>` on every webhook
   * delivery; deliveries without it are rejected.
   */
  INSTANTLY_WEBHOOK_SECRET: z.string().min(24).optional(),
  /**
   * Comma-separated emails of the platform operators. Only they can route Instantly
   * mailboxes to a workspace, because the API keys are shared by the whole deployment.
   */
  FOXAIM_OPERATOR_EMAILS: z.string().optional(),
  // Ashby API keys are read by name from workspace settings (any *ASHBY_API_KEY variable),
  // see lib/ashby. Dover connects per workspace over OAuth (lib/dover/oauth.ts).
});

let cached: z.infer<typeof schema> | null = null;

export function env() {
  if (cached) return cached;
  // Treat `KEY=` (empty, as in .env.example) as unset so optional values and defaults apply.
  const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ""));
  raw.FOXAIM_APP_URL = resolveAppUrl(raw);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  if (parsed.data.UNIPILE_MODE === "live" && !parsed.data.FOXAIM_UNIPILE_API_KEY) {
    throw new Error("FOXAIM_UNIPILE_API_KEY is required when UNIPILE_MODE=live");
  }
  cached = parsed.data;
  warnIfDevUsesRemoteDb(cached.FOXAIM_SUPABASE_URL);
  return cached;
}

/**
 * Local development is meant to run against `supabase start` (see README). Make it
 * loud when `next dev` is pointed at a hosted project, which is usually production.
 */
function warnIfDevUsesRemoteDb(url: string) {
  if (process.env.NODE_ENV !== "development") return;
  const host = new URL(url).hostname;
  if (host === "localhost" || host === "127.0.0.1") return;
  console.warn(
    `\n⚠  FOXAIM_SUPABASE_URL points at ${host}, not local Supabase. You are developing against a hosted database.\n` +
      "   Run `npm run db:start && npm run db:env` to use local Supabase instead.\n",
  );
}

export function appUrl(path = "") {
  return new URL(path, env().FOXAIM_APP_URL).toString();
}

/**
 * Fallback when FOXAIM_APP_URL is unset: on Vercel, the project's
 * production domain (a system variable Vercel sets automatically), so OAuth
 * metadata and email links never point at localhost in production.
 * Set FOXAIM_APP_URL explicitly for custom domains.
 */
export function defaultAppUrl(e: Record<string, string | undefined>): string {
  const host = e.VERCEL_PROJECT_PRODUCTION_URL?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return host ? `https://${host}` : "http://localhost:3000";
}

/** FOXAIM_APP_URL, else the old NEXT_PUBLIC_APP_URL name (existing .env files), else defaultAppUrl(). */
export function resolveAppUrl(e: Record<string, string | undefined>): string {
  return e.FOXAIM_APP_URL || e.NEXT_PUBLIC_APP_URL || defaultAppUrl(e);
}
