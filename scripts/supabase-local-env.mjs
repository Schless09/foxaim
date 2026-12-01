#!/usr/bin/env node
/**
 * Points .env.local at the local Supabase stack started by `npm run db:start`.
 * Reads the URL and keys from `supabase status` and writes them under the FOXAIM_
 * names the app uses, leaving every other line in .env.local untouched.
 *
 * If .env.local held a non-local (hosted) Supabase URL, the old file is kept as
 * .env.local.backup first, so production keys are never silently lost.
 *
 *   npm run db:env
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const ENV_FILE = ".env.local";

let raw;
try {
  raw = execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
} catch {
  console.error("Local Supabase is not running. Start it with `npm run db:start` (needs Docker).");
  process.exit(1);
}
const status = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));

const values = {
  FOXAIM_SUPABASE_URL: status.API_URL,
  FOXAIM_SUPABASE_PUBLISHABLE_KEY: status.PUBLISHABLE_KEY,
  FOXAIM_SUPABASE_SERVICE_ROLE_KEY: status.SECRET_KEY,
};
for (const [k, v] of Object.entries(values)) {
  if (!v) {
    console.error(`supabase status did not return a value for ${k}. Update the Supabase CLI (npm install).`);
    process.exit(1);
  }
}

let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : readFileSync(".env.example", "utf8");
const current = text.match(/^FOXAIM_SUPABASE_URL=(.*)$/m)?.[1]?.trim();
if (existsSync(ENV_FILE) && current && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(current)) {
  copyFileSync(ENV_FILE, `${ENV_FILE}.backup`);
  console.log(`${ENV_FILE} pointed at ${current}; saved a copy to ${ENV_FILE}.backup`);
}

for (const [k, v] of Object.entries(values)) {
  const line = `${k}=${v}`;
  const re = new RegExp(`^${k}=.*$`, "m");
  text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
}
writeFileSync(ENV_FILE, text);

console.log(`${ENV_FILE} now uses local Supabase at ${values.FOXAIM_SUPABASE_URL}`);
console.log(`Studio (browse tables):     ${status.STUDIO_URL}`);
console.log(`Mailpit (sign-up / magic link emails): ${status.MAILPIT_URL}`);
