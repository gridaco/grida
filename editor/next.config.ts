import path from "path";
import type { NextConfig } from "next";
import { Platform } from "@/lib/platform";
import { withSentryConfig, type SentryBuildOptions } from "@sentry/nextjs";
import createMDX from "@next/mdx";
import { apiPolicy } from "./lib/api/policy";

const DOCS_URL = process.env.NEXT_PUBLIC_DOCS_URL || "https://docs.grida.co";
// The Next.js docs deployment owns the /docs prefix and its asset routes.
const DOCS_NEXT_ORIGIN = process.env.GRIDA_DOCS_NEXT_ORIGIN?.replace(
  /\/+$/,
  ""
);
const DOCS_LEGACY_ASSET_ORIGIN =
  process.env.GRIDA_DOCS_LEGACY_ASSET_ORIGIN?.replace(/\/+$/, "");
// Blog deployment origin, without /blog; the standalone app owns that base path.
const BLOG_URL = process.env.NEXT_PUBLIC_BLOG_URL || "https://blog.grida.co";
const USE_TELEMETRY =
  process.env.NODE_ENV === "production" &&
  process.env.NEXT_PUBLIC_GRIDA_USE_TELEMETRY === "1";

const withMDX = createMDX({
  // Add markdown plugins here, as desired
});

// These static Next.js exports use the same base path here and upstream.
function staticExportRewrites(basePath: string, origin: string) {
  const destination = `${origin}${basePath}`;
  return [
    // Vercel appends a server output suffix to requests with an `rsc` header.
    // Strip it so the static site receives the original navigation file path.
    {
      source: `${basePath}/:path(.*)\\.segments/:segment(.*)\\.segment\\.rsc`,
      destination: `${destination}/:path`,
    },
    {
      source: `${basePath}/:path(.*)\\.rsc`,
      destination: `${destination}/:path`,
    },
    // An empty wildcard would add a trailing slash to the upstream root.
    { source: basePath, destination },
    { source: `${basePath}/:path*`, destination: `${destination}/:path*` },
  ];
}

const nextConfig: NextConfig = {
  // GRIDA-SEC-012 — API errors must reach the machine boundary without a
  // framework redirect. The explicit web-only rule below retains web behavior.
  skipTrailingSlashRedirect: true,
  pageExtensions: ["js", "jsx", "mdx", "ts", "tsx"],
  // @app/ui is a workspace package shipping raw TSX; Next must transpile it.
  transpilePackages: ["@app/ui"],
  experimental: {
    mdxRs: true,
  },
  // CI typechecks via .github/workflows/test.yml (pnpm typecheck). Skipping
  // the in-build TypeScript pass removes ~30s of redundant work from every
  // Vercel deploy. Next 16 already does not run ESLint during `next build`,
  // so no `eslint:` key is needed.
  typescript: { ignoreBuildErrors: true },
  images: {
    dangerouslyAllowLocalIP: process.env.NODE_ENV === "development",
    remotePatterns: [
      {
        protocol: "http",
        hostname: "127.0.0.1",
      },
      {
        protocol: "https",
        hostname: "mozagqllybnbytfcmvdh.supabase.co",
      },
      {
        protocol: "https",
        hostname: "mozagqllybnbytfcmvdh-all.supabase.co",
      },
      {
        protocol: "https",
        hostname: "*.grida.co",
      },
      {
        protocol: "https",
        hostname: "*.unsplash.com",
      },
    ],
  },
  async redirects() {
    return [
      {
        source: `/:path(${apiPolicy.webPathGuard}.+)/`,
        destination: "/:path",
        permanent: true,
      },
      // FX docs are published at /docs/fx (from gridaco/fx — see
      // apps/docs/sources.json); /fx is the FX website, rewritten below.
      {
        source: "/fx/docs/:path*",
        destination: "/docs/fx/:path*",
        permanent: true,
      },
      // /login => /sign-in
      {
        source: "/login",
        destination: "/sign-in",
        permanent: true,
      },
      // /d
      {
        source: "/d",
        destination: "/",
        permanent: true,
      },
      // DO NOT ADD BELOW. this will match all paths with 3 segments.
      // {
      //   source: "/:org/:proj/:id",
      //   destination: "/:org/:proj/:id/data",
      //   permanent: true,
      // },
      // {
      //   source: "/:org/:proj/:id/data",
      //   destination: "/:org/:proj/:id/data/responses",
      //   permanent: true,
      // },
      // {
      //   source: "/:org/:proj/:id/settings",
      //   destination: "/:org/:proj/:id/settings/general",
      //   permanent: true,
      // },
      {
        // GRIDA-SEC-012 — this legacy web shape also matches /api/v1/*.
        source: `/:org(${apiPolicy.webPathGuard}[^/]+)/:proj/:id/connect`,
        destination: "/:org/:proj/:id/connect/share",
        permanent: false,
      },
      // static pages from docs
      {
        source: "/terms",
        destination: "/docs/support/terms-and-conditions",
        permanent: true,
      },
      {
        source: "/privacy",
        destination: "/docs/support/privacy-policy",
        permanent: true,
      },
      {
        source: "/privacy-policy",
        destination: "/docs/support/privacy-policy",
        permanent: false,
      },
      {
        source: "/terms-and-conditions",
        destination: "/docs/support/terms-and-conditions",
        permanent: false,
      },
      {
        source: "/cookies-policy",
        destination: "/docs/support/cookies-policy",
        permanent: false,
      },
      // [Legacy]
      // code.grida.co
      {
        source: "/code",
        destination: "https://code.grida.co",
        permanent: false,
      },
      {
        source: "/figma",
        destination: "https://legacy.grida.co",
        permanent: false,
      },
      // Static redirects
      {
        source: "/join-slack",
        destination:
          "https://join.slack.com/t/gridaco/shared_invite/zt-nmf59381-prFEqq032K~aWe_zOekUmQ",
        permanent: true,
      },
      {
        source: "/github",
        destination: "https://github.com/gridaco",
        permanent: true,
      },
      {
        source: "/download",
        destination: "/downloads",
        permanent: true,
      },
    ];
  },
  rewrites: async () => {
    return [
      // Universal docs routing — resolves /_/<path> to the context-aware
      // canonical route. See docs/wg/platform/universal-docs-routing.md
      {
        source: "/_/:path*",
        destination: "/universal/:path*",
      },
      // Cached Docusaurus pages still request these assets after the cutover.
      ...(DOCS_NEXT_ORIGIN && DOCS_LEGACY_ASSET_ORIGIN
        ? [
            {
              source: "/docs/assets/:path*",
              destination: `${DOCS_LEGACY_ASSET_ORIGIN}/assets/:path*`,
            },
            {
              source: "/docs/img/:path*",
              destination: `${DOCS_LEGACY_ASSET_ORIGIN}/img/:path*`,
            },
          ]
        : []),
      ...(DOCS_NEXT_ORIGIN
        ? [
            { source: "/docs", destination: `${DOCS_NEXT_ORIGIN}/docs` },
            {
              source: "/docs/:path*",
              destination: `${DOCS_NEXT_ORIGIN}/docs/:path*`,
            },
          ]
        : [{ source: "/docs/:path*", destination: `${DOCS_URL}/:path*` }]),
      {
        // An empty wildcard adds a slash upstream, causing /blog to redirect to itself.
        source: "/blog",
        destination: `${BLOG_URL}/blog`,
      },
      {
        source: "/blog/:path*",
        destination: `${BLOG_URL}/blog/:path*`,
      },
      // The-Bundle
      {
        source: "/bundle",
        destination: `https://the-bundle-web.vercel.app/bundle`,
      },
      {
        source: "/bundle/:path*",
        destination: `https://the-bundle-web.vercel.app/bundle/:path*`,
      },
      ...staticExportRewrites("/fx", "https://grida-fx.vercel.app"),
      // Array rewrites run after the local files in public/examples/canvas.
      ...staticExportRewrites("/examples", "https://grida-examples.vercel.app"),
    ];
  },
  headers: async () => {
    return [
      {
        // GRIDA-SEC-010 — no framing/cache; origin-only referrers preserve form
        // Origin without exposing authorization paths or query values.
        source: "/oauth/consent",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Cache-Control", value: "no-store" },
          { key: "Referrer-Policy", value: "strict-origin" },
        ],
      },
      {
        source: "/v1/:path*",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: [
              "Content-Type",
              "Authorization",
              ...Object.values(Platform.headers),
            ].join(", "),
          },
        ],
      },

      // Canvas downloads served from public/examples/canvas.
      {
        source: "/examples/canvas/:name.grida1",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, OPTIONS",
          },
        ],
      },
    ];
  },
  turbopack: {
    // Pin the workspace root explicitly. Silences the "multiple lockfiles
    // detected" warning that surfaces in worktrees and avoids extra path
    // scanning during dependency resolution.
    root: path.resolve(process.cwd(), ".."),
    resolveAlias: {
      // #region pdfjs @see https://github.com/wojtekmaj/react-pdf?tab=readme-ov-file#nextjs
      canvas: "./empty-module.ts",
      // #endregion
    },
  },
  // No `webpack:` block — `next build` defaults to Turbopack in Next 16.
  // `next build --webpack` does not work on this codebase: @grida/canvas-wasm
  // imports `node:fs`/`node:crypto`, which webpack rejects with
  // UnhandledSchemeError. Turbopack stubs Node builtins on the browser target
  // automatically, so no fs/path fallback is needed here.
};

const sentry_build_options: SentryBuildOptions | null = USE_TELEMETRY
  ? ({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      silent: !process.env.CI, // Only print logs for uploading source maps in CI
      telemetry: false,
      widenClientFileUpload: false,
      sourcemaps: {
        disable: true,
        // [causes build time out error - enable once fixed]
        // disable:
        //   process.env.NODE_ENV === "development" ||
        //   process.env.VERCEL_ENV === "preview",
      },

      // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
      // This can increase your server load as well as your hosting bill.
      // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
      // side errors will fail.
      tunnelRoute: "/monitoring",
    } satisfies SentryBuildOptions)
  : null;

export default sentry_build_options
  ? withSentryConfig(withMDX(nextConfig), sentry_build_options)
  : withMDX(nextConfig);
