import { defineI18n } from "fumadocs-core/i18n";
import { loader } from "fumadocs-core/source";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { z } from "zod";
import catalog from "@/docs/.catalog.json";
import { docsUrl, isLocale, locales, origin, type Locale } from "./routing";

export const i18n = defineI18n({
  defaultLanguage: "en",
  languages: [...locales],
  hideLocale: "default-locale",
});

const docs = defineDocs({
  dir: "docs",
  docs: {
    schema: pageSchema.extend({
      publicSlug: z.array(z.string()).optional(),
      unlisted: z.boolean().optional(),
      editUrl: z.string().optional(),
      tags: z.array(z.string()).optional(),
      keywords: z.array(z.string()).optional(),
      image: z.string().optional(),
      sidebarLabel: z.string().optional(),
    }),
  },
  meta: { files: ["**/meta.json", "**/meta.*.json"], schema: metaSchema },
});

export const source = loader(docs.toFumadocsSource(), {
  i18n,
  baseUrl: "/docs",
  url: (slug, locale) =>
    docsUrl(
      slug.map(decodeURIComponent),
      locale && isLocale(locale) ? locale : "en"
    ),
  slugs: (file, next) => file.data.publicSlug ?? next(),
});

export const discoverableSource = {
  ...source,
  getPages: (...args: Parameters<typeof source.getPages>) =>
    source.getPages(...args).filter((page) => !page.data.unlisted),
};

const pagesByUrl = new Map(catalog.pages.map((page) => [page.url, page]));

export function catalogPage(url: string) {
  return pagesByUrl.get(url);
}

export function localizeFallbackHref(href: string | undefined, locale: Locale) {
  if (locale === "en" || !href?.startsWith("/docs")) return href;

  const url = new URL(href, origin);
  if (url.pathname !== "/docs" && !url.pathname.startsWith("/docs/"))
    return href;
  const parts = url.pathname
    .slice("/docs".length)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  if (parts[0] && isLocale(parts[0])) return href;

  const localized = docsUrl(parts, locale);
  return pagesByUrl.has(localized) ? localized + url.search + url.hash : href;
}

export function docsNavigation(locale: Locale) {
  const tree = source.getPageTree(locale);
  type Item = (typeof tree.children)[number];
  function configureSidebarItem(item: Item): Item {
    if (item.type === "folder") {
      return {
        ...item,
        defaultOpen: false,
        children: item.children.map(configureSidebarItem),
      };
    }
    if (item.type !== "page") return item;
    const label = catalogPage(item.url)?.sidebarLabel;
    return label ? { ...item, name: label } : item;
  }
  return { ...tree, children: tree.children.map(configureSidebarItem) };
}
