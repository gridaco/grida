#!/usr/bin/env python3
"""Check a Next docs build against a Docusaurus build of the same sources."""

import argparse
from collections import Counter
from dataclasses import dataclass, field
from html.parser import HTMLParser
import json
from pathlib import Path
import sys
from urllib.parse import unquote, urljoin, urlsplit
from xml.etree import ElementTree


HOST = "grida.co"
ORIGIN = f"https://{HOST}"
PREFIX = "/docs"
LANGUAGES = ("en", "fr", "ja", "ko")
HEADINGS = {f"h{level}" for level in range(1, 7)}
RENDERED_ELEMENTS = {"pre", "table", "img", "iframe", "blockquote"}


def public_path(path):
    return unquote(path).rstrip("/") or "/"


def is_docs(path):
    return path == PREFIX or path.startswith(f"{PREFIX}/")


def locale_of(path):
    prefix = path.removeprefix(PREFIX).lstrip("/").split("/", 1)[0]
    return prefix if prefix in LANGUAGES[1:] else "en"


def public_url(href, source):
    url = urlsplit(urljoin(ORIGIN + source, href))
    return url, public_path(url.path)


def canonical_url(href, source):
    url, path = public_url(href, source)
    return url.scheme, url.netloc, path, url.query, unquote(url.fragment)


class Document(HTMLParser):
    def __init__(self, file):
        super().__init__(convert_charrefs=True)
        self.article_depth = self.navigation_depth = self.h1 = 0
        self.headings = set()
        self.ids = set()
        self.links = []
        self.navigation = set()
        self.elements = Counter()
        self.robots = set()
        self.canonicals = []
        self.alternates = {}
        self.feed(file.read_text(encoding="utf-8"))
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "article":
            self.article_depth += 1
        if tag in {"aside", "nav"}:
            self.navigation_depth += 1
        if tag == "meta" and (attrs.get("name") or attrs.get("property") or "").lower() == "robots":
            self.robots.update(
                item.strip() for item in (attrs.get("content") or "").lower().split(",")
            )
        if tag == "link" and attrs.get("href"):
            rel = (attrs.get("rel") or "").lower().split()
            if "canonical" in rel:
                self.canonicals.append(attrs["href"])
            if "alternate" in rel and attrs.get("hreflang"):
                self.alternates[attrs["hreflang"].lower()] = attrs["href"]
        if anchor := attrs.get("id"):
            self.ids.add(anchor)
            if self.article_depth and tag in HEADINGS:
                self.headings.add(anchor)
        if tag == "a" and (name := attrs.get("name")):
            self.ids.add(name)
        if tag == "a" and (href := attrs.get("href")):
            if self.article_depth:
                self.links.append(href)
            if self.navigation_depth and not self.article_depth:
                self.navigation.add(href)
        if self.article_depth and tag in RENDERED_ELEMENTS:
            self.elements[tag] += 1
        if self.article_depth and tag == "h1":
            self.h1 += 1

    def handle_endtag(self, tag):
        if tag == "article":
            self.article_depth -= 1
        if tag in {"aside", "nav"}:
            self.navigation_depth -= 1

    def blocks(self, directive):
        return directive in self.robots or "none" in self.robots


@dataclass
class Build:
    pages: dict[str, Document] = field(default_factory=dict)
    redirects: dict[str, tuple[int, str]] = field(default_factory=dict)
    resources: list[tuple[str, Path]] = field(default_factory=list)
    sitemap: set[str] = field(default_factory=set)
    has_sitemap: bool = False

    def add_page(self, url, file):
        if url in self.pages:
            raise ValueError(f"Duplicate rendered page for {url} ({file})")
        self.pages[url] = Document(file)

    def add_sitemap(self, file):
        self.has_sitemap = True
        for entry in ElementTree.parse(file).findall(".//{*}url/{*}loc"):
            if entry.text:
                url, path = public_url(entry.text.strip(), PREFIX)
                if url.netloc == HOST and is_docs(path):
                    self.sitemap.add(path)

    def asset_exists(self, path):
        for mount, folder in self.resources:
            if path.startswith(mount + "/"):
                relative = Path(path.removeprefix(mount + "/"))
                if ".." not in relative.parts and (folder / relative).is_file():
                    return True
        return False


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8"))


def docusaurus_build(root):
    result = Build(resources=[(PREFIX, root)])
    for file in sorted(root.rglob("index.html")):
        route = public_path("/".join((PREFIX, *file.parent.relative_to(root).parts)))
        result.add_page(route, file)
    if not result.pages:
        raise ValueError(f"No Docusaurus pages under {root}")
    for file in sorted(root.rglob("sitemap.xml")):
        result.add_sitemap(file)
    return result


def next_build(root, public_dir=None):
    prerender = read_json(root / "prerender-manifest.json")
    routes = read_json(root / "routes-manifest.json")
    base = routes.get("basePath", "").rstrip("/")
    static_mount = PREFIX + "/_next/static"
    result = Build(
        resources=[
            (base, public_dir or root.parent / "public"),
            (static_mount, root / "static"),
            ("/_next/static", root / "static"),
        ]
    )
    app = root / "server/app"
    for raw, info in sorted(prerender["routes"].items()):
        route = public_path(base + raw)
        if not is_docs(route):
            continue
        internal = public_path(raw).lstrip("/") or "index"
        file = app / f"{internal}.html"
        if file.is_file():
            result.add_page(route, file)
            continue
        if route.rsplit("/", 1)[-1] == "sitemap.xml":
            body = app / f"{internal}.body"
            if body.is_file():
                result.add_sitemap(body)
        location = info.get("initialHeaders", {}).get("location")
        if location:
            result.redirects[route] = (info.get("initialStatus", 0), location)
    for entry in routes.get("redirects", []):
        raw = entry["source"]
        if entry.get("internal") or any(token in raw for token in (":", "*", "(")):
            continue
        route = public_path(raw)
        if is_docs(route):
            result.redirects[route] = (entry["statusCode"], entry["destination"])
    public_sitemap = (public_dir or root.parent / "public") / (
        "sitemap.xml" if base == PREFIX else "docs/sitemap.xml"
    )
    if public_sitemap.is_file():
        result.add_sitemap(public_sitemap)
    if not result.pages:
        raise ValueError(f"No prerendered Next docs pages under {root}")
    return result


def route_dispositions(file):
    result = {}
    if file is None:
        return result
    for raw, entry in read_json(file).items():
        route = public_path(raw)
        if not is_docs(route) or urlsplit(raw).path != raw or route in result:
            raise ValueError(f"Invalid or duplicate route disposition: {raw}")
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid route disposition: {raw}")
        action = entry.get("action")
        reason = entry.get("reason")
        if (
            action not in {"add", "redirect", "retire"}
            or not isinstance(reason, str)
            or not reason.strip()
        ):
            raise ValueError(f"Disposition needs an action and a reason: {raw}")
        if action == "redirect":
            target = entry.get("target")
            if not isinstance(target, str) or not target.startswith(("/", "https://")):
                raise ValueError(f"Redirect disposition needs a destination: {raw}")
        result[route] = entry
    return result


def read_catalog(file):
    if file is None:
        return {}
    result = {}
    for row in read_json(file)["pages"]:
        url, route = public_url(row["url"], PREFIX)
        if url.netloc != HOST or not is_docs(route):
            raise ValueError(f"Catalog URL is outside the docs site: {row['url']}")
        if route in result:
            raise ValueError(f"Duplicate catalog URL: {route}")
        if row["locale"] != locale_of(route):
            raise ValueError(f"Catalog locale disagrees with the URL: {row['url']}")
        if not isinstance(row["unlisted"], bool):
            raise ValueError(f"Missing catalog visibility: {row['url']}")
        result[route] = row
    return result


def unresolved_links(build):
    failures = Counter()
    for route, page in build.pages.items():
        for href in page.links:
            url, target = public_url(href, route)
            if url.netloc != HOST:
                continue
            if not is_docs(target):
                raw = urlsplit(href)
                if not raw.scheme and not href.startswith(("/", "#", "?")):
                    failures[route, href, target, "relative-link-outside-docs"] += 1
                continue
            fragment = unquote(url.fragment)
            redirected = build.redirects.get(target)
            if redirected and 300 <= redirected[0] < 400:
                url, target = public_url(redirected[1], target)
                if url.netloc != HOST or not is_docs(target):
                    continue
                fragment = unquote(url.fragment) or fragment
            destination = build.pages.get(target)
            if destination is not None:
                if fragment and fragment not in destination.ids:
                    failures[route, href, target, "fragment-missing"] += 1
            elif not build.asset_exists(target):
                reason = (
                    "markdown-source-link"
                    if target.endswith((".md", ".mdx"))
                    else "target-missing"
                )
                failures[route, href, target, reason] += 1
    return failures


def alternate_urls(page, route):
    return {
        locale: canonical_url(url, route) for locale, url in page.alternates.items()
    }


def check_route_changes(old, new, ledger, issues):
    old_routes, new_routes = old.pages.keys(), new.pages.keys()
    for route in sorted(old_routes - new_routes):
        if route not in ledger:
            issues.append({"issue": "route-missing", "route": route})
    for route in sorted(new_routes - old_routes):
        if route not in ledger:
            issues.append({"issue": "route-added", "route": route})
    for route, disposition in sorted(ledger.items()):
        action = disposition["action"]
        valid = False
        if action == "add":
            valid = route in new_routes and route not in old_routes
        elif action == "retire":
            valid = (
                route in old_routes
                and route not in new_routes
                and route not in new.redirects
            )
        elif action == "redirect":
            redirect = new.redirects.get(route)
            if route in old_routes and route not in new_routes and redirect:
                status, target = redirect
                actual = canonical_url(target, route)
                expected = canonical_url(disposition["target"], route)
                valid = 300 <= status < 400 and actual == expected
                if valid and actual[1] == HOST and is_docs(actual[2]):
                    page = new.pages.get(actual[2])
                    valid = page is not None and (
                        not actual[4] or actual[4] in page.ids
                    )
        if not valid:
            issues.append(
                {"issue": "unmet-disposition", "route": route, "action": action}
            )


def compare(old, new, ledger=None, catalog=None, *, candidate_legacy=False):
    ledger, catalog = ledger or {}, catalog or {}
    issues = []
    check_route_changes(old, new, ledger, issues)
    shared = old.pages.keys() & new.pages.keys()
    unlisted = {route for route, page in old.pages.items() if page.blocks("noindex")}
    unlisted.update(route for route, row in catalog.items() if row["unlisted"])
    hidden_in_navigation = set()

    for route, page in sorted(new.pages.items()):
        # Locale links reached from an unlisted page do not expose it to readers
        # browsing the public navigation.
        for href in page.navigation if route not in unlisted else ():
            url, target = public_url(href, route)
            if url.netloc == HOST and target != route and target in unlisted:
                hidden_in_navigation.add(target)
        old_page = old.pages.get(route)
        if route in catalog or (old_page and old_page.canonicals):
            expected = canonical_url(route, route)
            values = [canonical_url(href, route) for href in page.canonicals]
            if values != [expected] or not urlsplit(page.canonicals[0]).netloc:
                issues.append(
                    {"issue": "canonical", "route": route, "expected": ORIGIN + route}
                )
        noindex = route in unlisted
        nofollow = (old_page and old_page.blocks("nofollow")) or (
            route in catalog and catalog[route]["unlisted"]
        )
        for directive, expected in (("noindex", noindex), ("nofollow", bool(nofollow))):
            if page.blocks(directive) != expected:
                issues.append(
                    {
                        "issue": "robots",
                        "route": route,
                        "directive": directive,
                        "expected": expected,
                    }
                )
        if old_page is None:
            continue
        if missing := sorted(old_page.headings - page.ids):
            issues.append({"issue": "heading-ids", "route": route, "missing": missing})
        if old_page.h1 <= 1 and page.h1 > 1:
            issues.append({"issue": "duplicate-article-title", "route": route})
        if alternate_urls(page, route) != alternate_urls(old_page, route):
            issues.append({"issue": "language-alternates", "route": route})

    for route in sorted(hidden_in_navigation):
        issues.append({"issue": "unlisted-in-navigation", "route": route})
    for route in sorted(catalog.keys() - new.pages.keys()):
        issues.append({"issue": "catalog-page-missing", "route": route})
    unexpected_sitemap_entries = unlisted & new.sitemap
    if candidate_legacy:
        # Legacy search pages declared noindex and still appeared in the sitemap.
        unexpected_sitemap_entries -= old.sitemap
    for route in sorted(unexpected_sitemap_entries):
        issues.append({"issue": "unlisted-in-sitemap", "route": route})
    if old.has_sitemap and not new.has_sitemap:
        issues.append({"issue": "sitemap-missing"})
    elif new.has_sitemap:
        for route in sorted(new.sitemap - new.pages.keys()):
            issues.append({"issue": "sitemap-route-without-page", "route": route})
        sitemap_routes = (old.sitemap & new.pages.keys()) - unlisted
        for route in sorted(sitemap_routes - new.sitemap):
            issues.append({"issue": "sitemap-page-missing", "route": route})

    old_links, new_links = unresolved_links(old), unresolved_links(new)
    for (route, href, target, reason), count in sorted((new_links - old_links).items()):
        issues.append(
            {
                "issue": reason,
                "route": route,
                "href": href,
                "target": target,
                "occurrences": count,
            }
        )

    def locales(routes):
        counts = Counter(map(locale_of, routes))
        return {locale: counts[locale] for locale in LANGUAGES}

    return {
        "passed": not issues,
        "routes": {
            "legacy": locales(old.pages),
            "candidate": locales(new.pages),
            "shared": locales(shared),
        },
        "issues": issues,
        "inherited_link_issues": [
            {
                "source": route,
                "href": href,
                "target": target,
                "issue": reason,
                "occurrences": count,
            }
            for (route, href, target, reason), count in sorted(
                (old_links & new_links).items()
            )
        ],
        "changed_article_elements": [
            route
            for route in sorted(shared)
            if old.pages[route].elements != new.pages[route].elements
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("legacy", type=Path, help="Docusaurus build directory")
    parser.add_argument("candidate", type=Path, help="Next .next directory")
    parser.add_argument(
        "--candidate-legacy",
        action="store_true",
        help="Read the candidate as Docusaurus output for a positive control",
    )
    parser.add_argument("--public", type=Path, help="Candidate public assets directory")
    parser.add_argument("--catalog", type=Path, help="Candidate docs/.catalog.json")
    parser.add_argument(
        "--dispositions", type=Path, help="JSON map of reviewed public route changes"
    )
    parser.add_argument(
        "--output", type=Path, help="Write the report to this file instead of stdout"
    )
    args = parser.parse_args()
    try:
        legacy = docusaurus_build(args.legacy)
        candidate = (
            docusaurus_build(args.candidate)
            if args.candidate_legacy
            else next_build(args.candidate, args.public)
        )
        report = compare(
            legacy,
            candidate,
            route_dispositions(args.dispositions),
            read_catalog(args.catalog),
            candidate_legacy=args.candidate_legacy,
        )
        output = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
        if args.output:
            args.output.write_text(output, encoding="utf-8")
            print(f"{len(report['issues'])} parity issues. Report at {args.output}")
        else:
            print(output, end="")
    except (OSError, ValueError, TypeError, KeyError, ElementTree.ParseError) as error:
        print(f"Cannot check docs parity: {error}", file=sys.stderr)
        return 2
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
