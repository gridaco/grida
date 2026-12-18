export const algolia = {
  appId: "1ZAWX8WPMC",
  // Public query key from the Docusaurus DocSearch configuration.
  searchKey: "6fa4836dd0147e0ec0425c65c24a3257",
  indexName: "grida-co",
};

export const docsAnalyticsId = "G-T0S919XJ07";

export function usesAlgoliaSearch() {
  return (
    (process.env.DOCS_SEARCH_PROVIDER ??
      (process.env.VERCEL_ENV === "production" ? "algolia" : "local")) ===
    "algolia"
  );
}
