export const origin = "https://grida.co";
export const locales = ["en", "ja", "fr", "ko"] as const;

export type Locale = (typeof locales)[number];

export function isLocale(value: string): value is Locale {
  return locales.some((locale) => locale === value);
}

export function docsUrl(slug: string[], locale: Locale = "en") {
  const encoded = slug.map((segment) =>
    encodeURIComponent(segment).replaceAll("%40", "@")
  );
  return ["/docs", ...(locale === "en" ? [] : [locale]), ...encoded].join("/");
}

export function parseDocsRoute(segments: string[] = []) {
  const [head, ...rest] = segments;
  if (head && head !== "en" && isLocale(head)) {
    return { locale: head, slug: rest };
  }
  return { locale: "en" as const, slug: segments };
}
