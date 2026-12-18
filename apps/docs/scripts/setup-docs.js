const path = require("node:path");
const copy = require("./docs-site-gen/copy-docs");
const copyTranslations = require("./docs-site-gen/copy-translations");
const { stageFumadocs } = require("./docs-site-gen/stage-fumadocs");
const sources = require("./sources");

const site = path.join(__dirname, "..");

function setup_docs({ sources_optional = false, legacy = false } = {}) {
  copy({ sources_optional });
  if (legacy) {
    copyTranslations();
    return;
  }
  copyTranslations.clearGeneratedDocsTranslations(site);
  stageFumadocs({
    root: path.join(site, "docs"),
    sidebars: require("../sidebars"),
    editUrl: (file) =>
      sources.edit_url(file) ??
      "https://github.com/gridaco/grida/edit/main/docs/" + encodeURI(file),
  });
}

module.exports = setup_docs;
