"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useFetchSearch } from "fumadocs-core/search/client";
import { useEffect } from "react";

export function SearchPage({ locale, url }: { locale: string; url: string }) {
  const query = useSearchParams()?.get("q") ?? "";
  const { data, error, isLoading, onSearchChange } = useFetchSearch({
    api: "/docs/api/search",
    locale,
  });
  useEffect(() => onSearchChange(query), [query, onSearchChange]);

  return (
    <div className="space-y-4">
      <form action={url} role="search" className="flex gap-2">
        <label htmlFor="docs-search" className="sr-only">
          Search docs
        </label>
        <input
          id="docs-search"
          key={query}
          name="q"
          defaultValue={query}
          className="min-w-0 flex-1 rounded border bg-fd-background px-3 py-2"
        />
        <button className="rounded border px-3 py-2">Search</button>
      </form>
      {error && <p role="alert">Search is unavailable.</p>}
      {isLoading && <p role="status">Searching…</p>}
      {query && data?.query === query && data.items.length === 0 && (
        <p>No results found.</p>
      )}
      <ul className="space-y-3">
        {data?.items
          .flatMap((item) => (item.type === "table" ? item.rows : [item]))
          .map((item) => (
            <li key={item.id}>
              <Link className="underline" href={item.url}>
                {item.content}
              </Link>
            </li>
          ))}
      </ul>
    </div>
  );
}
