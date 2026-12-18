const fs = require("node:fs");
const path = require("node:path");
const posix = path.posix;
const { createHash } = require("node:crypto");
const { parse, stringify } = require("yaml");
const { map_prose } = require("../sources/links");

const translatedLanguages = ["ja", "fr", "ko"];
const languages = ["en", ...translatedLanguages];
const markdown = /\.mdx?$/i;
const translationSuffix = new RegExp(
  `\\.(${translatedLanguages.join("|")})(\\.mdx?)$`
);
const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const stableOrder = new Intl.Collator("en", { numeric: true });

function sortedEntries(root, directory) {
  return fs
    .readdirSync(path.join(root, directory), { withFileTypes: true })
    .sort((a, b) => stableOrder.compare(a.name, b.name));
}

function scan(root, directory = "") {
  const documents = [];
  const translations = [];
  const categories = new Map();
  const excluded = [];

  function readDirectory(directory) {
    for (const entry of sortedEntries(root, directory)) {
      const file = posix.join(directory, entry.name);
      if (entry.name === "_category_.json" && entry.isFile()) {
        categories.set(
          directory,
          JSON.parse(fs.readFileSync(path.join(root, file), "utf8"))
        );
        excluded.push(file);
      } else if (
        file === "AGENTS.md" ||
        /^[._]/.test(entry.name) ||
        entry.name.endsWith(".plan.md")
      ) {
        excluded.push(file);
      } else if (entry.isDirectory() && entry.name === "translations") {
        const manifest = path.join(root, file, "meta.json");
        if (fs.existsSync(manifest)) {
          const { translations: locales = [] } = JSON.parse(
            fs.readFileSync(manifest, "utf8")
          );
          for (const locale of translatedLanguages.filter((language) =>
            locales.includes(language)
          )) {
            const localeDirectory = posix.join(file, locale);
            if (!fs.existsSync(path.join(root, localeDirectory))) continue;
            for (const item of sortedEntries(root, localeDirectory)) {
              if (
                item.isFile() &&
                !/^[._]/.test(item.name) &&
                !item.name.endsWith(".plan.md")
              ) {
                translations.push({
                  source: posix.join(localeDirectory, item.name),
                  logical: posix.join(directory, item.name),
                  locale,
                });
              }
            }
          }
        }
        excluded.push(file);
      } else if (entry.isDirectory()) {
        readDirectory(file);
      } else if (entry.isFile() && markdown.test(file)) {
        const translation = translationSuffix.exec(file);
        if (translation) {
          const [suffix, locale, extension] = translation;
          translations.push({
            source: file,
            logical: file.slice(0, -suffix.length) + extension,
            locale,
          });
        } else {
          documents.push(file);
        }
      }
    }
  }
  readDirectory(directory);
  return { documents, translations, categories, excluded };
}

function splitDocument(bytes) {
  const raw = bytes.toString("utf8");
  const match = frontmatter.exec(raw);
  return {
    attributes: match ? (parse(match[1]) ?? {}) : {},
    content: match ? raw.slice(match[0].length) : raw,
  };
}

function numberPrefix(name) {
  if (/^\d+[-_.]\d+/.test(name)) return { name };
  const match = /^(\d+)\s*[-_.]+\s*([^-_.\s].*)$/.exec(name);
  return match ? { name: match[2], position: Number(match[1]) } : { name };
}

function routeFields(file, attributes) {
  const parsed = posix.parse(file);
  const indexed = [
    "index",
    "readme",
    posix.basename(parsed.dir).toLowerCase(),
  ].includes(parsed.name.toLowerCase());
  const parts = parsed.dir ? parsed.dir.split("/") : [];
  const parsePrefixes = attributes.parse_number_prefixes !== false;
  const filename = parsePrefixes
    ? numberPrefix(parsed.name)
    : { name: parsed.name };
  const directory = parsePrefixes
    ? parts.map((part) => numberPrefix(part).name)
    : parts;
  const id = [...directory, attributes.id ?? filename.name].join("/");
  const relative =
    attributes.slug ?? (indexed ? "" : (attributes.id ?? filename.name));
  const slug = posix
    .resolve("/", ...directory, relative)
    .split("/")
    .filter(Boolean);
  return {
    id,
    slug,
    indexed,
    position: attributes.sidebar_position ?? filename.position,
  };
}

function publicUrl(slug, locale) {
  const root = locale === "en" ? ["docs"] : ["docs", locale];
  return "/" + [...root, ...slug].map((part) => encodeURI(part)).join("/");
}

function pageName(file, attributes, content) {
  if (typeof attributes.title === "string") return attributes.title;
  let heading;
  map_prose(
    content,
    (prose) => {
      heading ??= /^ {0,3}#\s+(.+?)[ \t]*#*$/m.exec(prose)?.[1];
      return prose;
    },
    { protectInlineCode: false }
  );
  return (
    heading?.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "") ??
    posix.parse(file).name.replace(/-/g, " ")
  );
}

function readPage(root, source, logical, locale, editUrl) {
  const bytes = fs.readFileSync(path.join(root, source));
  const { attributes, content } = splitDocument(bytes);
  if (attributes.draft === true) return null;
  const { id, slug, indexed, position } = routeFields(logical, attributes);
  const parsed = posix.parse(logical);
  const file =
    locale === "en"
      ? logical
      : posix.join(parsed.dir, `${parsed.name}.${locale}${parsed.ext}`);
  return {
    file,
    source,
    logical,
    locale,
    id,
    slug,
    indexed,
    position,
    url: publicUrl(slug, locale),
    title: pageName(logical, attributes, content),
    description: attributes.description,
    sidebarLabel: attributes.sidebar_label,
    unlisted: attributes.unlisted === true,
    editUrl: attributes.custom_edit_url ?? editUrl(source),
    tags: Array.isArray(attributes.tags)
      ? attributes.tags
          .map((tag) => (typeof tag === "string" ? tag : (tag.id ?? tag.label)))
          .filter(Boolean)
      : [],
    translated: true,
    sourceHash: createHash("sha256").update(bytes).digest("hex"),
    attributes,
    content,
  };
}

function catalogEntry(page) {
  const {
    file,
    source,
    locale,
    slug,
    url,
    title,
    description,
    sidebarLabel,
    position,
    unlisted,
    editUrl,
    tags,
    translated,
    sourceHash,
  } = page;
  return {
    file,
    source,
    locale,
    slug,
    url,
    title,
    description,
    sidebarLabel,
    sidebarPosition: position,
    unlisted,
    editUrl,
    tags,
    translated,
    sourceHash,
    keywords: page.attributes.keywords,
    image: page.attributes.image,
  };
}

function syntheticPage(file, slug, title, description, content) {
  return {
    file,
    source: file,
    logical: file,
    locale: "en",
    id: slug.join("/"),
    slug,
    indexed: posix.basename(file) === "index.md",
    url: publicUrl(slug, "en"),
    title,
    description,
    unlisted: false,
    tags: [],
    translated: true,
    attributes: {},
    content,
  };
}

function bullet(label, target) {
  return `- [${label.replaceAll("[", "\\[").replaceAll("]", "\\]")}](${target})`;
}

function appendGeneratedPages(root, pages, categories) {
  const published = pages.filter((page) => !page.unlisted);
  for (const [directory, category] of categories) {
    const link = category.link;
    if (link?.type !== "generated-index") continue;
    const slug = (link.slug ?? `/category/${posix.basename(directory)}`)
      .split("/")
      .filter(Boolean);
    const file = slug.join("/") + ".md";
    const description = link.description ?? "";
    pages.push(
      syntheticPage(
        file,
        slug,
        link.title ?? category.label,
        description,
        published
          .filter((page) => posix.dirname(page.logical) === directory)
          .sort((a, b) => compareMenu(a, b))
          .map((page) => bullet(page.sidebarLabel ?? page.title, page.url))
          .join("\n")
      )
    );
  }

  const tagConfig = path.join(root, "tags.yml");
  if (!fs.existsSync(tagConfig)) return;
  const vocabulary = parse(fs.readFileSync(tagConfig, "utf8"));
  const byTag = new Map();
  for (const page of published) {
    for (const tag of page.tags) {
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push(page);
    }
  }
  if (!byTag.size) return;
  const tagPages = [];
  for (const [key, taggedPages] of byTag) {
    const definition = vocabulary[key];
    const normalized = definition?.permalink ?? key;
    const slug = ["tags", ...normalized.split("/").filter(Boolean)];
    tagPages.push(
      syntheticPage(
        slug.join("/") + ".md",
        slug,
        definition?.label ?? key,
        definition?.description,
        taggedPages
          .sort((a, b) => stableOrder.compare(a.title, b.title))
          .map((page) => bullet(page.title, page.url))
          .join("\n")
      )
    );
  }
  tagPages.sort((a, b) => stableOrder.compare(a.title, b.title));
  const sections = new Map();
  for (const page of tagPages) {
    const letter = page.title.trim().charAt(0).toUpperCase();
    if (!sections.has(letter)) sections.set(letter, []);
    sections.get(letter).push(bullet(page.title, page.url));
  }
  const tagIndex = [...sections]
    .map(
      ([letter, links]) => `## ${letter} [#${letter}]\n\n${links.join("\n")}`
    )
    .join("\n\n");
  pages.push(
    syntheticPage(
      "tags/index.md",
      ["tags"],
      "Tags",
      "Browse Grida documentation by topic.",
      tagIndex
    ),
    ...tagPages
  );
}

function compareMenu(a, b) {
  const position = (a.position ?? Infinity) - (b.position ?? Infinity);
  return (
    position ||
    stableOrder.compare(a.sidebarLabel ?? a.title, b.sidebarLabel ?? b.title)
  );
}

function pathLookup(pages) {
  const map = new Map(pages.map((page) => [page.logical, page]));
  for (const page of pages) {
    const withoutExtension = page.logical.replace(markdown, "");
    if (!map.has(withoutExtension)) map.set(withoutExtension, page);
    const directory = posix.dirname(page.logical);
    if (page.indexed && !map.has(directory)) map.set(directory, page);
    const slug = page.slug.join("/");
    if (!map.has(slug)) map.set(slug, page);
  }
  return map;
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function rewriteBody(content, page, pages, localizedAssets, root) {
  const locale = page.locale;
  const directory = posix.dirname(page.logical);
  function rewrite(raw, asset) {
    const wrapped = raw.startsWith("<") && raw.endsWith(">");
    const target = wrapped ? raw.slice(1, -1) : raw;
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(target) || target.startsWith("/"))
      return raw;
    const [, pathname, suffix] = /^([^?#]*)(.*)$/s.exec(target);
    if (!pathname) return raw;
    const relative = posix
      .normalize(posix.join(directory, decode(pathname)))
      .replace(/\/$/, "");
    if (relative === ".." || relative.startsWith("../")) return raw;
    const document = pages.get(relative);
    if (document && !asset) {
      // The site landing page continues to advertise the public English CLI
      // reference, including from translated copies.
      const targetLocale =
        page.slug.length === 0 && document.url === "/docs/cli" ? "en" : locale;
      return publicUrl(document.slug, targetLocale) + suffix;
    }

    const actual = localizedAssets.get(`${locale}:${relative}`) ?? relative;
    if (
      !fs.statSync(path.join(root, actual), { throwIfNoEntry: false })?.isFile()
    )
      return raw;
    if (asset) {
      const relativeAsset = encodeURI(posix.relative(directory, actual));
      const href = relativeAsset.startsWith(".")
        ? relativeAsset
        : "./" + relativeAsset;
      return wrapped ? `<${href}${suffix}>` : href + suffix;
    }
    return raw;
  }

  return map_prose(content, (prose) =>
    prose
      .replace(
        /(!?\[(?:[^\]\\\r\n]|\\[^\r\n]|\r?\n(?![ \t]*\r?\n))*\]\(\s*)(<[^>\n]*>|[^\s)]+)/g,
        (_, prefix, destination) =>
          prefix + rewrite(destination, prefix.startsWith("!"))
      )
      .replace(
        /^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^>\n]*>|\S+)/gm,
        (_, prefix, destination) =>
          prefix +
          rewrite(
            destination,
            /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#>]|$)/i.test(destination)
          )
      )
      .replace(
        /(\s(?:href|src)=)(["'])([^"'\n]*)\2/g,
        (_, prefix, quote, destination) =>
          prefix + quote + rewrite(destination, prefix.includes("src")) + quote
      )
  );
}

function writeJson(root, file, value) {
  const destination = path.join(root, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, JSON.stringify(value, null, 2) + "\n");
}

function menuPath(file) {
  return file.replace(markdown, "");
}

function stageNavigation(root, pages, categories, sidebars) {
  const menu = new Map();
  const byId = new Map(
    pages.filter((page) => !page.unlisted).map((page) => [page.id, page])
  );
  const documents = pages.filter((page) => !page.unlisted);
  function folder(directory) {
    if (!menu.has(directory)) menu.set(directory, { children: [] });
    return menu.get(directory);
  }
  for (const page of documents) {
    if (page.sourceHash === undefined) continue;
    const directory = posix.parse(page.file).dir;
    const current = folder(directory);
    current.children.push({
      kind: "page",
      name: posix.basename(menuPath(page.file)),
      title: page.title,
      sidebarLabel: page.sidebarLabel,
      position: page.position,
    });
    if (page.indexed) current.index ??= page;
    let child = directory;
    while (child) {
      const parent = posix.parse(child).dir;
      const siblings = folder(parent).children;
      const name = posix.basename(child);
      if (
        !siblings.some((node) => node.kind === "folder" && node.name === name)
      ) {
        const category = categories.get(child);
        siblings.push({
          kind: "folder",
          name,
          title: category?.label ?? numberPrefix(name).name,
          position: category?.position ?? numberPrefix(name).position,
        });
      }
      child = parent;
    }
  }
  const rootOrder = [];
  for (const node of sidebars?.tutorialSidebar ?? []) {
    if (node.type === "doc") {
      const page = byId.get(node.id);
      if (page) rootOrder.push(menuPath(page.file));
      continue;
    }
    if (node.type !== "category") continue;
    const generated = node.items.find(
      (item) => typeof item === "object" && item.type === "autogenerated"
    );
    const pagePaths = node.items
      .map((item) => (typeof item === "string" ? item : item.id))
      .map((id) => byId.get(id))
      .filter(Boolean);
    const dirname =
      generated?.dirName ??
      (pagePaths.length ? pagePaths[0].file.split("/")[0] : "");
    if (!dirname || !menu.has(dirname)) continue;
    rootOrder.push(dirname);
    const group = folder(dirname);
    group.title = node.label;
    group.defaultOpen = node.collapsed === false;
    if (pagePaths.length) {
      group.order = pagePaths
        .filter((page) => page !== group.index)
        .map((page) => posix.relative(dirname, menuPath(page.file)));
    }
  }
  for (const dirname of ["reference", "wg", "together"]) {
    if (menu.has(dirname)) rootOrder.push(dirname);
  }

  const blueprints = menu.get("@designto-code");
  const flags = menu.get("@designto-code/flags");
  for (const group of sidebars?.apiSidebar ?? []) {
    if (group.type !== "category" || !group.items.length) continue;
    const items = group.items.flatMap((item) =>
      item.type === "category" ? item.items : [item]
    );
    const first = byId.get(items[0]?.id);
    if (!first) continue;
    const directory = posix.dirname(first.file);
    const node =
      directory === "@designto-code"
        ? blueprints
        : directory === "@designto-code/flags"
          ? flags
          : undefined;
    if (!node) continue;
    node.title = directory.endsWith("/flags") ? group.label : "Design to Code";
    node.defaultOpen = group.collapsed === false;
    const entry = (item) => {
      const page = byId.get(typeof item === "string" ? item : item.id);
      return page ? [posix.relative(directory, menuPath(page.file))] : [];
    };
    node.order = group.items.flatMap((item) =>
      item.type === "category"
        ? [`---${item.label}---`, ...item.items.flatMap(entry)]
        : entry(item)
    );
  }

  const together = menu.get("together");
  if (together) {
    together.links = (sidebars?.togetherSidebar ?? [])
      .filter((item) => item.type === "link")
      .map((item) => `[${item.label}](${item.href})`);
  }

  for (const [directory, node] of menu) {
    const category = categories.get(directory);
    const indexLink = category?.link;
    const linkedPage =
      indexLink?.type === "doc" ? byId.get(indexLink.id) : undefined;
    const generatedIndex =
      indexLink?.type === "generated-index"
        ? pages.find(
            (page) =>
              page.sourceHash === undefined &&
              page.slug.join("/") ===
                (
                  indexLink.slug ?? `category/${posix.basename(directory)}`
                ).replace(/^\//, "")
          )
        : undefined;
    const ordered = node.children
      .slice()
      .sort(compareMenu)
      .map((child) => child.name);
    const featured = directory ? (node.order ?? []) : rootOrder;
    const indexes = directory ? (linkedPage ?? node.index) : undefined;
    writeJson(root, posix.join(directory, "meta.json"), {
      title: category?.label ?? node.title,
      defaultOpen:
        category?.collapsed !== undefined
          ? !category.collapsed
          : node.defaultOpen,
      pagesIndex: generatedIndex
        ? `[${generatedIndex.title}](${generatedIndex.url})`
        : indexes
          ? posix.relative(directory, menuPath(indexes.file))
          : undefined,
      pages: [...new Set([...featured, ...ordered]), ...(node.links ?? [])],
    });
  }
}

function stageFumadocs({ root, editUrl, sidebars }) {
  const { documents, translations, categories, excluded } = scan(root);
  const english = [];
  for (const source of documents) {
    const page = readPage(root, source, source, "en", editUrl);
    if (page) english.push(page);
    else excluded.push(source);
  }

  const bases = new Map(english.map((page) => [page.logical, page]));
  const translated = new Map();
  const translationSources = new Map();
  const localizedAssets = new Map();
  for (const { source, logical, locale } of translations) {
    const key = `${locale}:${logical}`;
    const previous = translationSources.get(key);
    if (previous) {
      throw new Error(`Duplicate docs translation: ${previous} and ${source}`);
    }
    translationSources.set(key, source);
    if (!markdown.test(source)) {
      const file = posix.join(
        posix.dirname(logical),
        "_translations",
        locale,
        posix.basename(logical)
      );
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(root, source), path.join(root, file));
      localizedAssets.set(key, file);
      continue;
    }

    const base = bases.get(logical);
    const page = base && readPage(root, source, logical, locale, editUrl);
    if (!page) {
      excluded.push(source);
      continue;
    }
    page.slug = base.slug;
    page.url = publicUrl(base.slug, locale);
    page.unlisted ||= base.unlisted;
    if (!Array.isArray(page.attributes.tags)) page.tags = base.tags;
    translated.set(key, page);
  }

  appendGeneratedPages(root, english, categories);
  const known = new Set();
  for (const page of english) {
    if (known.has(page.url))
      throw new Error(`Duplicate docs route: ${page.url} (${page.file})`);
    known.add(page.url);
  }

  const targets = pathLookup(english);
  for (const item of excluded)
    fs.rmSync(path.join(root, item), { recursive: true, force: true });
  for (const page of [...english, ...translated.values()]) {
    const content = rewriteBody(
      page.content,
      page,
      targets,
      localizedAssets,
      root
    ).replaceAll(
      "@site/src/components/VimeoEmbed",
      "@/src/components/VimeoEmbed"
    );
    const normalized = page.file.endsWith(".mdx")
      ? map_prose(content, (prose) =>
          prose.replace(/^<!--[^\n]*?-->[ \t]*$/gm, "")
        )
      : content;
    const output = path.join(root, page.file);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(
      output,
      "---\n" +
        stringify({
          ...page.attributes,
          title: page.title,
          description: page.description,
          publicSlug: page.slug,
          sidebarLabel: page.sidebarLabel,
          unlisted: page.unlisted,
          editUrl: page.editUrl,
          tags: page.tags,
          translated: page.translated,
        }) +
        "---\n" +
        normalized
    );
  }
  stageNavigation(root, english, categories, sidebars);

  const pages = [];
  for (const locale of languages) {
    for (const page of english) {
      if (locale === "en") pages.push(catalogEntry(page));
      else
        pages.push(
          catalogEntry(
            translated.get(`${locale}:${page.logical}`) ?? {
              ...page,
              locale,
              url: publicUrl(page.slug, locale),
              translated: false,
            }
          )
        );
    }
  }
  writeJson(root, ".catalog.json", { pages });
}

module.exports = { stageFumadocs };
