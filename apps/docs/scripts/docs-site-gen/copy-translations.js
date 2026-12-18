const fse = require("fs-extra");
const path = require("node:path");

const docsSiteRoot = path.join(__dirname, "../..");
const nativeLocaleSuffix = /^(.+)\.(fr|ja|ko)(\.mdx?)$/;
const legacyExtensions = new Set([
  ".md",
  ".mdx",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".mp4",
  ".webm",
  ".webp",
  ".mov",
]);

function generatedLocaleDocs(siteRoot, locale) {
  return path.join(
    siteRoot,
    "i18n",
    locale,
    "docusaurus-plugin-content-docs",
    "current"
  );
}

// Preserve locale messages, theme configuration, blog content, and versioned docs.
function clearGeneratedDocsTranslations(siteRoot) {
  const localeRoot = path.join(siteRoot, "i18n");
  if (!fse.existsSync(localeRoot)) return;
  for (const entry of fse.readdirSync(localeRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      fse.removeSync(generatedLocaleDocs(siteRoot, entry.name));
    }
  }
}

function planTranslations(siteRoot) {
  const docsRoot = path.join(siteRoot, "docs");
  const copies = new Map();
  const removals = [];

  function copyToLocale(source, locale, relativePath) {
    const destination = path.join(
      generatedLocaleDocs(siteRoot, locale),
      relativePath
    );
    const previous = copies.get(destination);
    if (previous && previous !== source)
      throw new Error(
        `Duplicate ${locale} translation for ${relativePath}: ${previous} and ${source}`
      );
    copies.set(destination, source);
  }

  function addLegacyTranslations(directory, locales) {
    const relativeDirectory = path.relative(docsRoot, path.dirname(directory));
    for (const locale of locales) {
      const localeDirectory = path.join(directory, locale);
      if (!fse.statSync(localeDirectory).isDirectory()) continue;
      for (const filename of fse.readdirSync(localeDirectory)) {
        const source = path.join(localeDirectory, filename);
        if (
          legacyExtensions.has(path.extname(filename)) &&
          fse.statSync(source).isFile()
        ) {
          copyToLocale(source, locale, path.join(relativeDirectory, filename));
        }
      }
    }
    removals.push(directory);
  }

  function visit(directory) {
    for (const filename of fse.readdirSync(directory)) {
      const source = path.join(directory, filename);
      const stat = fse.statSync(source);
      if (stat.isDirectory()) {
        const manifest = path.join(source, "meta.json");
        const locales =
          filename === "translations" && fse.existsSync(manifest)
            ? fse.readJsonSync(manifest).translations
            : undefined;
        if (locales) addLegacyTranslations(source, locales);
        else visit(source);
        continue;
      }

      const match = nativeLocaleSuffix.exec(filename);
      if (!stat.isFile() || !match) continue;

      const [, basename, locale, extension] = match;
      const englishName = basename + extension;
      const english = path.join(directory, englishName);
      if (
        nativeLocaleSuffix.test(englishName) ||
        !fse.statSync(english, { throwIfNoEntry: false })?.isFile()
      )
        throw new Error(
          `Missing English doc for translation ${source}: ${english}`
        );

      copyToLocale(source, locale, path.relative(docsRoot, english));
      removals.push(source);
    }
  }

  visit(docsRoot);
  return { copies, removals };
}

function copyTranslations(siteRoot = docsSiteRoot) {
  // Validate both source layouts before clearing or changing generated files.
  const { copies, removals } = planTranslations(siteRoot);
  clearGeneratedDocsTranslations(siteRoot);
  for (const [destination, source] of copies) {
    fse.copySync(source, destination, { overwrite: false, errorOnExist: true });
    if (process.env.DEBUG) {
      console.log(
        `[copy-translations] ${path.relative(siteRoot, source)} -> ${path.relative(siteRoot, destination)}`
      );
    }
  }
  for (const source of removals) fse.removeSync(source);
}

module.exports = copyTranslations;
module.exports.clearGeneratedDocsTranslations = clearGeneratedDocsTranslations;

if (require.main === module) copyTranslations();
