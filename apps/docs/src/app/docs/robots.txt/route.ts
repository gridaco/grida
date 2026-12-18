export const dynamic = "force-static";

export function GET() {
  return new Response(
    "User-agent: *\nDisallow:\nSitemap: https://grida.co/docs/sitemap.xml\n",
    {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    }
  );
}
