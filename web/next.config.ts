import type { NextConfig } from "next";

const config: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  // the app has two root layouts, so the 404 page is src/app/global-not-found.tsx
  experimental: { globalNotFound: true },
};

export default config;
