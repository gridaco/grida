import "katex/dist/katex.css";
import "../../globals.css";
import { GoogleAnalytics } from "@next/third-parties/google";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { i18nProvider, uiTranslations } from "fumadocs-ui/i18n";
import { AlgoliaAttribution } from "@/src/components/algolia-attribution";
import { DocsProvider } from "@/src/components/docs-provider";
import { docsUrl, parseDocsRoute } from "@/src/lib/routing";
import { docsNavigation, i18n } from "@/src/lib/source";
import { docsAnalyticsId } from "@/src/lib/legacy-config";

const translations = i18n
  .translations()
  .extend(uiTranslations())
  .add({
    en: { displayName: "English" },
    fr: { displayName: "Français" },
    ja: { displayName: "日本語" },
    ko: { displayName: "한국어" },
  });

export default async function Layout({
  children,
  params,
}: LayoutProps<"/docs/[[...slug]]">) {
  const { locale } = parseDocsRoute((await params).slug);
  const provider = i18nProvider(translations, locale);

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <link
          rel="search"
          type="application/opensearchdescription+xml"
          title="Grida Docs"
          href="/docs/opensearch.xml"
        />
      </head>
      <body className="flex min-h-screen flex-col">
        <DocsProvider
          i18n={provider}
          search={{
            options: {
              api: "/docs/api/search",
              footer: <AlgoliaAttribution />,
            },
          }}
          theme={{ defaultTheme: "system" }}
        >
          <DocsLayout
            tree={docsNavigation(locale)}
            nav={{
              title: (
                <span className="flex items-center gap-2">
                  <img
                    src="/docs/navbar-logo.svg"
                    alt="Grida"
                    width={68}
                    height={22}
                    className="dark:hidden"
                  />
                  <img
                    src="/docs/navbar-logo-dark.svg"
                    alt="Grida"
                    width={68}
                    height={22}
                    className="hidden dark:block"
                  />
                  <span className="text-fd-muted-foreground">Docs</span>
                </span>
              ),
              url: docsUrl([], locale),
            }}
            githubUrl="https://github.com/gridaco/grida"
            links={[
              {
                type: "icon",
                on: "menu",
                text: "X",
                label: "X",
                url: "https://twitter.com/grida_co",
                external: true,
                icon: (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 300 271"
                    fill="currentColor"
                  >
                    <path d="m236 0h46l-101 115 118 156h-92.6l-72.5-94.8-83 94.8h-46l107-123-113-148h94.9l65.5 86.6zm-16.1 244h25.5l-165-218h-27.4z" />
                  </svg>
                ),
              },
              {
                type: "icon",
                on: "menu",
                text: "Slack",
                label: "Slack",
                url: "https://grida.co/join-slack",
                external: true,
                icon: (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 36 36"
                    fill="currentColor"
                  >
                    <path d="M13.257 18.99a3.776 3.776 0 0 1 3.777 3.753V32.2A3.78 3.78 0 0 1 13.257 36a3.776 3.776 0 0 1-3.777-3.8v-9.457a3.777 3.777 0 0 1 3.777-3.753Zm9.486 9.433a3.776 3.776 0 1 1-3.776 3.776v-3.776h3.776Zm9.456-9.457A3.78 3.78 0 0 1 36 22.743a3.776 3.776 0 0 1-3.8 3.777h-9.457a3.777 3.777 0 0 1 0-7.554H32.2ZM7.577 22.743a3.776 3.776 0 1 1-3.776-3.777h3.776v3.777Zm5.68-13.263a3.777 3.777 0 0 1 0 7.554H3.8A3.78 3.78 0 0 1 0 13.257 3.777 3.777 0 0 1 3.8 9.48h9.457Zm17.497.288a3.778 3.778 0 1 1 1.445 7.266h-3.776v-3.777a3.776 3.776 0 0 1 2.33-3.49ZM22.744 0a3.777 3.777 0 0 1 3.776 3.8v9.457a3.777 3.777 0 0 1-7.554 0V3.8A3.78 3.78 0 0 1 22.743 0ZM12.52.096A3.777 3.777 0 0 1 17.034 3.8v3.776h-3.777A3.776 3.776 0 0 1 12.52.096Z" />
                  </svg>
                ),
              },
            ]}
          >
            {children}
          </DocsLayout>
        </DocsProvider>
        {process.env.VERCEL_ENV === "production" && (
          <GoogleAnalytics gaId={docsAnalyticsId} />
        )}
      </body>
    </html>
  );
}
