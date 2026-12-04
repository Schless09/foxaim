import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settings, warn, error } = vi.hoisted(() => ({
  settings: { CRON_SECRET: undefined as string | undefined },
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: () => settings }));
vi.mock("@/lib/logger", () => ({ logger: { warn, error, info: vi.fn(), debug: vi.fn() } }));

import { isAuthorizedCron } from "@/lib/cron";

const SECRET = "0123456789abcdef0123456789abcdef";
const call = (authorization?: string) =>
  new Request("https://gtm.example.com/api/cron/sync", { headers: authorization ? { authorization } : {} });

describe("isAuthorizedCron", () => {
  beforeEach(() => {
    warn.mockReset();
    error.mockReset();
    settings.CRON_SECRET = SECRET;
    vi.stubEnv("NODE_ENV", "production");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("accepts the right bearer token without logging", () => {
    expect(isAuthorizedCron(call(`Bearer ${SECRET}`))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("warns on a missing header", () => {
    expect(isAuthorizedCron(call())).toBe(false);
    expect(warn).toHaveBeenCalledWith("cron.rejected", { path: "/api/cron/sync", reason: "missing_header" });
  });

  it("warns on a wrong token and never logs the token", () => {
    expect(isAuthorizedCron(call("Bearer wrong-token"))).toBe(false);
    expect(warn).toHaveBeenCalledWith("cron.rejected", { path: "/api/cron/sync", reason: "mismatch" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("wrong-token");
  });

  it("logs an error in production when no secret is configured", () => {
    settings.CRON_SECRET = undefined;
    expect(isAuthorizedCron(call("Bearer anything"))).toBe(false);
    expect(error).toHaveBeenCalledWith("cron.rejected", { path: "/api/cron/sync", reason: "no_secret_configured" });
  });

  it("allows unauthenticated calls outside production when no secret is configured", () => {
    settings.CRON_SECRET = undefined;
    vi.stubEnv("NODE_ENV", "development");
    expect(isAuthorizedCron(call())).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });
});
