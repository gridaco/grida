import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  assetPrefix: "/docs/_assets",
  images: {
    // Content images are served from their source URLs through the /docs mount.
    unoptimized: true,
  },
  async redirects() {
    return [
      { source: "/", destination: "/docs", permanent: false },
      ...["", "/fr", "/ja", "/ko"].flatMap((locale) => [
        {
          source: `/docs${locale}/blog`,
          destination: "/blog",
          permanent: false,
        },
      ]),
    ];
  },
};

export default withMDX(config);
