import json
from pathlib import Path
import tempfile
import unittest

from check import (
    compare,
    docusaurus_build,
    next_build,
    read_catalog,
    route_dispositions,
)


ORIGIN = "https://grida.co"


def html(route, *, robots="", canonical=True, nav="", article="", alternates=None):
    head = f'<link rel="canonical" href="{ORIGIN}{route}">' if canonical else ""
    if robots:
        head += f'<meta name="robots" content="{robots}">'
    for lang, path in (alternates or {}).items():
        head += f'<link rel="alternate" hreflang="{lang}" href="{ORIGIN}{path}">'
    return f"<html><head>{head}</head><body><aside>{nav}</aside><article>{article}</article></body></html>"


class ParityTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.old, self.new = self.root / "build", self.root / ".next"
        self.pages = {}
        self.base = ""
        self.redirects = []

    @staticmethod
    def write(file, text):
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def legacy(self, route, **kwargs):
        self.write(
            self.old / route.removeprefix("/docs").lstrip("/") / "index.html",
            html(route, **kwargs),
        )

    def candidate(self, route, **kwargs):
        internal = route.removeprefix(self.base) or "/"
        self.pages[internal] = {}
        name = internal.lstrip("/") or "index"
        self.write(self.new / "server/app" / f"{name}.html", html(route, **kwargs))

    def sitemap(self, root, routes):
        urls = "".join(f"<url><loc>{ORIGIN}{route}</loc></url>" for route in routes)
        contents = f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{urls}</urlset>'
        if root == self.new:
            internal = "/docs/sitemap.xml".removeprefix(self.base)
            self.pages[internal] = {}
            self.write(root / "server/app" / f"{internal.lstrip('/')}.body", contents)
        else:
            self.write(root / "sitemap.xml", contents)

    def build(self):
        self.write(
            self.new / "prerender-manifest.json", json.dumps({"routes": self.pages})
        )
        self.write(
            self.new / "routes-manifest.json",
            json.dumps({"basePath": self.base, "redirects": self.redirects}),
        )
        return next_build(self.new)

    def test_positive_control_and_public_routes_mount(self):
        self.base = "/docs"
        locales = {"en": "/docs", "fr": "/docs/fr", "x-default": "/docs"}
        for route in ("/docs", "/docs/fr"):
            article = (
                '<h1>Guide</h1><h2 id="details">Details</h2><a href="#details">Go</a>'
            )
            self.legacy(route, article=article, alternates=locales)
            self.candidate(route, article=article, alternates=locales)
        self.sitemap(self.old, ["/docs", "/docs/fr"])
        self.sitemap(self.new, ["/docs", "/docs/fr"])
        legacy = docusaurus_build(self.old)
        self.assertTrue(compare(legacy, legacy)["passed"])
        report = compare(legacy, self.build())
        self.assertTrue(report["passed"], report["issues"])
        self.assertEqual(
            report["routes"]["shared"], {"en": 1, "fr": 1, "ja": 0, "ko": 0}
        )

    def test_search_retains_legacy_noindex_and_stays_out_of_candidate_sitemap(self):
        self.legacy("/docs")
        self.candidate("/docs")
        searches = ["/docs/search", "/docs/fr/search"]
        for route in searches:
            file = self.old / route.removeprefix("/docs/") / "index.html"
            self.write(
                file,
                html(route, robots="noindex, follow").replace(
                    'name="robots"', 'property="robots"'
                ),
            )
            self.candidate(route, robots="noindex, follow")
        self.sitemap(self.old, ["/docs", *searches])
        self.sitemap(self.new, ["/docs"])
        old = docusaurus_build(self.old)

        self.assertTrue(compare(old, old, candidate_legacy=True)["passed"])
        report = compare(old, self.build())
        self.assertTrue(report["passed"], report["issues"])

        self.sitemap(self.new, ["/docs", *searches])
        report = compare(old, self.build())
        self.assertEqual(
            report["issues"],
            [
                {"issue": "unlisted-in-sitemap", "route": route}
                for route in sorted(searches)
            ],
        )

        self.sitemap(self.new, ["/docs"])
        self.candidate("/docs/search")
        report = compare(old, self.build())
        self.assertEqual(
            report["issues"],
            [
                {
                    "issue": "robots",
                    "route": "/docs/search",
                    "directive": "noindex",
                    "expected": True,
                }
            ],
        )

    def test_detects_spike_regressions(self):
        self.legacy(
            "/docs", article='<a href="/docs/fx/install">Install</a><h1>Docs</h1>'
        )
        self.legacy("/docs/fr", article="<h1>Bienvenue</h1>")
        self.legacy("/docs/fx/install", article='<h2 id="setup">Setup</h2>')
        self.legacy("/docs/cli/retired", robots="noindex, nofollow")
        self.sitemap(self.old, ["/docs", "/docs/fr", "/docs/fx/install"])

        self.candidate(
            "/docs",
            canonical=False,
            nav='<a href="/docs/cli/retired">Retired</a>',
            article='<a href="/docs/fx/01-install.md">Install</a><h1>Docs</h1><h1>Docs</h1>',
        )
        self.candidate("/docs/fx/install", article='<a href="#setup">Setup</a>')
        self.candidate("/docs/cli/retired", robots="noindex")
        self.candidate("/docs/_history/draft")
        self.sitemap(
            self.new,
            ["/docs", "/docs/fx/install", "/docs/cli/retired", "/docs/unpublished"],
        )

        report = compare(docusaurus_build(self.old), self.build())
        issues = {entry["issue"] for entry in report["issues"]}
        self.assertFalse(report["passed"])
        self.assertTrue(
            {
                "route-missing",
                "route-added",
                "canonical",
                "duplicate-article-title",
                "heading-ids",
                "robots",
                "unlisted-in-navigation",
                "unlisted-in-sitemap",
                "sitemap-route-without-page",
                "markdown-source-link",
                "fragment-missing",
            }.issubset(issues),
            report["issues"],
        )

    def test_reviewed_route_dispositions_are_verified(self):
        for route in ("/docs", "/docs/old", "/docs/obsolete"):
            self.legacy(route)
        for route in ("/docs", "/docs/new"):
            self.candidate(route)
        file = self.root / "dispositions.json"
        rows = {
            "/docs/new": {"action": "add", "reason": "Replacement page"},
            "/docs/obsolete": {"action": "retire", "reason": "Approved retirement"},
            "/docs/old": {
                "action": "redirect",
                "target": "/docs/new",
                "reason": "Preserve the old URL",
            },
        }
        self.write(file, json.dumps(rows))
        old, ledger = docusaurus_build(self.old), route_dispositions(file)
        self.assertFalse(compare(old, self.build(), ledger)["passed"])
        self.redirects = [
            {"source": "/docs/old", "statusCode": 308, "destination": "/docs/new"}
        ]
        self.assertTrue(compare(old, self.build(), ledger)["passed"])
        rows["/docs/new"]["reason"] = ""
        self.write(file, json.dumps(rows))
        with self.assertRaisesRegex(ValueError, "reason"):
            route_dispositions(file)

    def test_reports_inherited_broken_links_without_hiding_new_ones(self):
        link = '<a href="/docs/preexisting">Old broken link</a>'
        self.legacy("/docs", article=link)
        self.candidate("/docs", article=link * 2 + '<a href="/docs/newbroken">New</a>')
        report = compare(docusaurus_build(self.old), self.build())
        self.assertEqual(len(report["inherited_link_issues"]), 1)
        self.assertEqual(len(report["issues"]), 2)
        self.assertTrue(all(issue["occurrences"] == 1 for issue in report["issues"]))

    def test_relative_links_are_resolved_as_browser_routes(self):
        self.legacy("/docs")
        self.candidate(
            "/docs",
            article='<a href="guide">Wrong root</a><a href="/pricing">Pricing</a>',
        )
        report = compare(docusaurus_build(self.old), self.build())
        self.assertEqual(
            report["issues"],
            [
                {
                    "issue": "relative-link-outside-docs",
                    "route": "/docs",
                    "href": "guide",
                    "target": "/guide",
                    "occurrences": 1,
                }
            ],
        )

    def test_catalog_rejects_duplicates_and_missing_pages(self):
        row = {"url": "/docs/fr/guide", "locale": "fr", "unlisted": False}
        file = self.root / "catalog.json"
        self.write(file, json.dumps({"pages": [row, row]}))
        with self.assertRaisesRegex(ValueError, "Duplicate catalog"):
            read_catalog(file)
        self.write(file, json.dumps({"pages": [row]}))
        self.legacy("/docs")
        self.candidate("/docs")
        report = compare(
            docusaurus_build(self.old), self.build(), catalog=read_catalog(file)
        )
        self.assertEqual(
            report["issues"], [{"issue": "catalog-page-missing", "route": row["url"]}]
        )

    def test_unlisted_locale_selector_does_not_make_pages_discoverable(self):
        for route, alternate in (
            ("/docs/secret", "/docs/fr/secret"),
            ("/docs/fr/secret", "/docs/secret"),
        ):
            kwargs = {
                "robots": "noindex, nofollow",
                "nav": f'<a href="{alternate}">Other locale</a>',
            }
            self.legacy(route, **kwargs)
            self.candidate(route, **kwargs)
        self.assertTrue(compare(docusaurus_build(self.old), self.build())["passed"])


if __name__ == "__main__":
    unittest.main()
