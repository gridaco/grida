import React from "react";
import NextLink from "next/link";
import { sitemap } from "./data/sitemap";

type Props = React.ComponentPropsWithRef<"a"> & { href: string };

/** Let the browser load other sites without Next.js prefetch or client routing. */
export default function SiteLink(props: Props) {
  return sitemap.usesAppRouter(props.href) ? (
    <NextLink {...props} />
  ) : (
    <a {...props} />
  );
}
