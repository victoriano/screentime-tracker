import type { NextConfig } from "next";

// STT_CLOUD=1 builds the static site for Cloudflare (see cloud/): no API routes (route.ts files are
// skipped), the browser queries the Parquet files in R2 with DuckDB-WASM instead.
const cloud = process.env.STT_CLOUD === "1";

const nextConfig: NextConfig = {
  ...(cloud
    ? { output: "export", pageExtensions: ["tsx"], env: { NEXT_PUBLIC_STT_CLOUD: "1" }, distDir: "out", images: { unoptimized: true } }
    : { cacheComponents: true, partialPrefetching: true }),
  serverExternalPackages: ["@duckdb/node-api"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
