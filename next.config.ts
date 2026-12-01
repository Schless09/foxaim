import type { NextConfig } from "next";

// This is an authenticated, multi-tenant app: almost every route depends on the
// signed-in user and active workspace, so we use classic dynamic rendering
// rather than Cache Components.
const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Expose the Supabase URL and publishable key to the browser bundle. Both are
  // public by design. NEVER add FOXAIM_SUPABASE_SERVICE_ROLE_KEY here: anything
  // in `env` is inlined into client JavaScript.
  env: {
    FOXAIM_SUPABASE_URL: process.env.FOXAIM_SUPABASE_URL ?? "",
    FOXAIM_SUPABASE_PUBLISHABLE_KEY: process.env.FOXAIM_SUPABASE_PUBLISHABLE_KEY ?? "",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
