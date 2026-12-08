import "server-only";
import { env } from "@/lib/env";

/** Platform operators (FOXAIM_OPERATOR_EMAILS): the only people who can route shared Instantly keys. */
export function isOperator(email: string | null | undefined): boolean {
  if (!email) return false;
  const list = (env().FOXAIM_OPERATOR_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.includes(email.trim().toLowerCase());
}

/** Names (never values) of the configured environment variables matching a key pattern. */
export function keyEnvNames(re: RegExp): string[] {
  return Object.keys(process.env).filter((k) => re.test(k) && process.env[k]?.trim()).sort();
}
