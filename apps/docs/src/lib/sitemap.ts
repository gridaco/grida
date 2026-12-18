import { discoverableSource } from "./source";
import { docsUrl, origin, type Locale } from "./routing";

const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");

export function sitemap(locale: Locale) {
  const urls = [
    ...discoverableSource.getPages(locale).map((page) => page.url),
    docsUrl(["search"], locale),
  ]
    .map(
      (url) => `<url><loc>${escapeXml(new URL(url, origin).href)}</loc></url>`
    )
    .join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`,
    {
      headers: { "Content-Type": "application/xml" },
    }
  );
}
