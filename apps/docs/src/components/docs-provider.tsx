"use client";

import type { ComponentProps } from "react";
import { usePathname, useRouter } from "next/navigation";
import { RootProvider } from "fumadocs-ui/provider/next";
import { docsUrl, isLocale, parseDocsRoute } from "@/src/lib/routing";

export function DocsProvider(props: ComponentProps<typeof RootProvider>) {
  const pathname = usePathname();
  const router = useRouter();
  return (
    <RootProvider
      {...props}
      i18n={{
        ...props.i18n,
        onLocaleChange: (locale) => {
          if (!pathname || !isLocale(locale)) return;
          const parts = pathname
            .slice("/docs".length)
            .split("/")
            .filter(Boolean)
            .map(decodeURIComponent);
          router.push(
            docsUrl(parseDocsRoute(parts).slug, locale) +
              window.location.search +
              window.location.hash
          );
        },
      }}
    />
  );
}
