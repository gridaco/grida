import { createFromSource } from "fumadocs-core/search/server";
import { algolia, usesAlgoliaSearch } from "@/src/lib/legacy-config";
import { discoverableSource } from "@/src/lib/source";
import { origin } from "@/src/lib/routing";

const localSearch = createFromSource(discoverableSource);
const published = new Set(
  discoverableSource.getPages().map((page) => page.url)
);

interface Hit {
  url?: string;
  hierarchy?: Record<string, string | null>;
  content?: string;
}

export async function GET(request: Request) {
  if (!usesAlgoliaSearch()) return localSearch.GET(request);

  const query = new URL(request.url).searchParams.get("query")?.trim();
  if (!query) return Response.json([]);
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
