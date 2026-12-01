import { describe, expect, it } from "vitest";
import { defaultAppUrl, resolveAppUrl } from "@/lib/env";

describe("defaultAppUrl", () => {
  it("uses Vercel's production domain when available", () => {
    expect(defaultAppUrl({ VERCEL_PROJECT_PRODUCTION_URL: "foxaim.vercel.app" })).toBe("https://foxaim.vercel.app");
    expect(defaultAppUrl({ VERCEL_PROJECT_PRODUCTION_URL: "https://foxaim.vercel.app/" })).toBe("https://foxaim.vercel.app");
  });
  it("falls back to localhost for local development", () => {
    expect(defaultAppUrl({})).toBe("http://localhost:3000");
  });
});

describe("resolveAppUrl", () => {
  const vercel = { VERCEL_PROJECT_PRODUCTION_URL: "foxaim.vercel.app" };
  it("prefers FOXAIM_APP_URL, then the old NEXT_PUBLIC_APP_URL, then Vercel", () => {
    expect(resolveAppUrl({ ...vercel, FOXAIM_APP_URL: "https://app.foxaim.com", NEXT_PUBLIC_APP_URL: "https://old.example" })).toBe("https://app.foxaim.com");
    expect(resolveAppUrl({ ...vercel, NEXT_PUBLIC_APP_URL: "https://old.example" })).toBe("https://old.example");
    expect(resolveAppUrl(vercel)).toBe("https://foxaim.vercel.app");
  });
});
