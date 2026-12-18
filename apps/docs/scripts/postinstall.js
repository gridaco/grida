const setup_docs = require("./setup-docs");

// Installs may skip unavailable pinned sources. Site builds require them.
setup_docs({
  sources_optional: process.argv.includes("--sources=optional"),
  legacy: process.argv.includes("--legacy"),
});
