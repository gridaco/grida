export const dynamic = "force-static";

export function GET() {
  return new Response(
    '<?xml version="1.0" encoding="UTF-8"?>\n<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><ShortName>Grida Docs</ShortName><Description>Search Grida documentation</Description><Url type="text/html" template="https://grida.co/docs/search?q={searchTerms}" /></OpenSearchDescription>',
    { headers: { "Content-Type": "application/opensearchdescription+xml" } }
  );
}
