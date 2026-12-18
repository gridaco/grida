import { defineI18n } from "fumadocs-core/i18n";
import { createI18nSearchAPI } from "fumadocs-core/search/server";
import catalog from "@/docs/.catalog.json";
import { algolia, usesAlgoliaSearch } from "@/src/lib/legacy-config";
import { locales, origin } from "@/src/lib/routing";

const publicPages = catalog.pages.filter((page) => !page.unlisted);
const published = new Set(publicPages.map((page) => page.url));

// Use the generated catalog so cold search requests never have to load MDX.
const localSearch = createI18nSearchAPI("simple", {
  i18n: defineI18n({ defaultLanguage: "en", languages: [...locales] }),
  indexes: publicPages.map((page) => ({
    title: page.title,
    description: page.description,
    content: "",
    keywords: [...(page.keywords ?? []), ...page.tags].join(" "),
    url: page.url,
    locale: page.locale,
  })),
});

interface Hit {
  url?: string;
  hierarchy?: Record<string, string | null>;
  content?: string;
}

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("query")?.trim();
  if (!query) return Response.json([]);
  if (!usesAlgoliaSearch()) return localSearch.GET(request);

  const response = await fetch(
    `https://${algolia.appId}-dsn.algolia.net/1/indexes/${algolia.indexName}/query`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Algolia-Application-Id": algolia.appId,
        "X-Algolia-API-Key": algolia.searchKey,
      },
      body: JSON.stringify({
        query,
        facetFilters: ["language:en"],
        hitsPerPage: 15,
      }),
      signal: AbortSignal.timeout(5000),
    }
  ).catch(() => null);
  if (!response?.ok) return localSearch.GET(request);

  const data: { hits?: Hit[] } | null = await response.json().catch(() => null);
  if (!Array.isArray(data?.hits)) return localSearch.GET(request);

  const seen = new Set<string>();
  const results = data.hits.flatMap((hit) => {
    if (typeof hit?.url !== "string" || !URL.canParse(hit.url, origin))
      return [];
    const url = new URL(hit.url, origin);
    const path = url.pathname.replace(/\/$/, "");
    const href = path + url.hash;
    if (url.origin !== origin || !published.has(path) || seen.has(href))
      return [];
    const title = Object.values(hit.hierarchy ?? {})
      .filter((value) => typeof value === "string" && value.length > 0)
      .at(-1);
    const content = title ?? hit.content;
    if (typeof content !== "string" || !content) return [];
    seen.add(href);
    return [{ id: href, url: href, type: "page", content }];
  });
  return results.length ? Response.json(results) : localSearch.GET(request);
}
