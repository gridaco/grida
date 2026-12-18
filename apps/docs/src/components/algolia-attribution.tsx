import { usesAlgoliaSearch } from "@/src/lib/legacy-config";

export function AlgoliaAttribution() {
  if (!usesAlgoliaSearch()) return null;

  return (
    <a
      href="https://www.algolia.com/ref/docsearch/"
      className="ms-auto inline-flex items-center gap-2 text-xs text-fd-muted-foreground hover:underline"
    >
      Search by
      <img src="/docs/algolia.svg" alt="Algolia" width={66} height={15} />
    </a>
  );
}
