import { sitemap } from "@/src/lib/sitemap";

export const dynamic = "force-static";

export function GET() {
  return sitemap("fr");
}
