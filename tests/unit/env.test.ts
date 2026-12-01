import { describe, expect, it } from "vitest";
import { defaultAppUrl } from "@/lib/env";

describe("defaultAppUrl", () => {
  it("uses Vercel's production domain when available", () => {
    expect(defaultAppUrl({ VERCEL_PROJECT_PRODUCTION_URL: "foxaim.vercel.app" })).toBe("https://foxaim.vercel.app");
    expect(defaultAppUrl({ VERCEL_PROJECT_PRODUCTION_URL: "https://foxaim.vercel.app/" })).toBe("https://foxaim.vercel.app");
  });
  it("falls back to localhost for local development", () => {
    expect(defaultAppUrl({})).toBe("http://localhost:3000");
  });
});
