import { createFromSource } from "fumadocs-core/search/server";
import { algolia } from "@/src/lib/legacy-config";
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
  const provider =
    process.env.DOCS_SEARCH_PROVIDER ??
    (process.env.VERCEL_ENV === "production" ? "algolia" : "local");
  if (provider !== "algolia") {
    return localSearch.GET(request);
  }

  const query = new URL(request.url).searchParams.get("query")?.trim();
  if (!query) return Response.json([]);
  const response = await fetch(
    `https://${algolia.appId}-dsn.algolia.net/1/indexes/${algolia.indexName}/query`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Algolia-Application-Id": algolia.appId,
        "X-Algolia-API-Key": algolia.apiKey,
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

  const { hits } = (await response.json()) as { hits: Hit[] };
  const seen = new Set<string>();
  const results = hits.flatMap((hit) => {
    if (!hit.url || !URL.canParse(hit.url, origin)) return [];
    const url = new URL(hit.url, origin);
    const path = url.pathname.replace(/\/$/, "");
    const href = path + url.hash;
    if (url.origin !== origin || !published.has(path) || seen.has(href))
      return [];
    const title = Object.values(hit.hierarchy ?? {})
      .filter(Boolean)
      .at(-1);
    if (!title && !hit.content) return [];
    seen.add(href);
    return [
      { id: href, url: href, type: "page", content: title ?? hit.content },
    ];
  });
  return results.length ? Response.json(results) : localSearch.GET(request);
}
