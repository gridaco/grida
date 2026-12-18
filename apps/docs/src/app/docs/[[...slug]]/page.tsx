import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  EditOnGitHub,
} from "fumadocs-ui/layouts/docs/page";
import { createRelativeLink } from "fumadocs-ui/mdx";
import { AlgoliaAttribution } from "@/src/components/algolia-attribution";
import { docsComponents } from "@/src/components/mdx";
import { SearchPage } from "@/src/components/search-page";
import { docsUrl, locales, origin, parseDocsRoute } from "@/src/lib/routing";
import { catalogPage, localizeFallbackHref, source } from "@/src/lib/source";

type Props = PageProps<"/docs/[[...slug]]">;

export default async function Page({ params }: Props) {
  const { locale, slug } = parseDocsRoute((await params).slug);
  if (slug.length === 1 && slug[0] === "search") {
    return (
      <DocsPage>
        <DocsTitle>Search docs</DocsTitle>
        <Suspense>
          <SearchPage locale={locale} url={docsUrl(["search"], locale)} />
        </Suspense>
        <AlgoliaAttribution />
      </DocsPage>
    );
  }

  const page = source.getPage(slug, locale);
  if (!page) notFound();
  const { body: MDX, toc } = await page.data.load();
  const Link = createRelativeLink(source, page);
  const fallback = catalogPage(docsUrl(slug, locale))?.translated === false;
  const bodyHasTitle = toc.some((heading) => heading.depth === 1);

  return (
    <DocsPage toc={toc} full={page.data.full}>
      {!bodyHasTitle && <DocsTitle>{page.data.title}</DocsTitle>}
      {page.data.description && (
        <DocsDescription>{page.data.description}</DocsDescription>
      )}
      <DocsBody>
        <MDX
          components={docsComponents({
            a: ({ href, ...props }) => (
              <Link
                {...props}
                href={fallback ? localizeFallbackHref(href, locale) : href}
              />
            ),
          })}
        />
      </DocsBody>
      {page.data.editUrl && <EditOnGitHub href={page.data.editUrl} />}
    </DocsPage>
  );
}

export const dynamicParams = false;

export function generateStaticParams() {
  return locales.flatMap((locale) => {
    const prefix = locale === "en" ? [] : [locale];
    return [
      ...source.getPages(locale).map((page) => ({
        slug: [...prefix, ...page.slugs.map(decodeURIComponent)],
      })),
      { slug: [...prefix, "search"] },
    ];
  });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale, slug } = parseDocsRoute((await params).slug);
  const search = slug.length === 1 && slug[0] === "search";
  const page = source.getPage(slug, locale);
  if (!page && !search) notFound();

  const canonical = new URL(docsUrl(slug, locale), origin);
  const languages = Object.fromEntries(
    ([...locales, "x-default"] as const).map((language) => [
      language,
      new URL(docsUrl(slug, language === "x-default" ? "en" : language), origin)
        .href,
    ])
  );
  const title = page?.data.title ?? "Search docs";
  const description = page?.data.description;
  return {
    title,
    description,
    keywords: page?.data.keywords,
    alternates: { canonical, languages },
    robots:
      search || page?.data.unlisted
        ? { index: false, follow: search }
        : undefined,
    openGraph: {
      title,
      description,
      url: canonical,
      images: page?.data.image,
      locale,
    },
    icons: { icon: "/docs/favicon.png" },
  };
}
