// GRIDA-SEC-004 — the fixture uses the same isolated asset handler as Desktop.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, protocol } = require("electron");
require("../../scripts/hidden-electron.cjs")(app);

const [handlerFile, bundle, profile] = process.argv.slice(2);
const renderer = require(handlerFile);
app.setPath("userData", profile);
protocol.registerSchemesAsPrivileged([renderer.BUNDLED_RENDERER_SCHEME]);

app
  .whenReady()
  .then(async () => {
    renderer.installBundledRenderer(bundle);
    const session = renderer.bundledRendererSession();
    session.webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*"] },
      (_request, respond) => respond({ cancel: true })
    );
    const window = new BrowserWindow({
      show: false,
      webPreferences: { session, sandbox: true, contextIsolation: true },
    });

    const manifest = JSON.parse(
      readFileSync(path.join(bundle, ".vite/manifest.json"), "utf8")
    );
    const find = (predicate) =>
      Object.entries(manifest)
        .filter(([source]) => predicate(source))
        .map(([, entry]) => "/" + entry.file);
    const art = find((source) =>
      /\/home\/artwork\/(slides|image|workflows|video)\.svg$/.test(source)
    );
    const cursors = find((source) =>
      /\/css-cursors-grida\/[^/]+\.png$/.test(source)
    );
    const appIcons = find((source) =>
      /\/macos\/icons\/[^/]+\.webp$/.test(source)
    );
    assert.equal(art.length, 4);
    assert.ok(cursors.length >= 11);
    assert.ok(appIcons.length > 0);
    const images = [
      ...art,
      ...art.map((file) => file + "#still"),
      ...cursors,
      ...appIcons,
      "/onboarding/welcome.webp",
      "/onboarding/chatgpt.webp",
      "/onboarding/workspace.webp",
    ];
    const fontFamilies = [
      "Inter Variable",
      "Inconsolata Variable",
      "Caveat Variable",
    ];

    await window.loadURL(
      renderer.BUNDLED_RENDERER_BASE_URL + "/desktop/welcome"
    );
    const result = await window.webContents.executeJavaScript(`
    (async () => {
      const failures = [];
      await Promise.all(${JSON.stringify(images)}.map(async (source) => {
        const image = new Image();
        image.src = source;
        try {
          await image.decode();
          if (!image.naturalWidth) failures.push(source);
        } catch {
          failures.push(source);
        }
      }));
      const missingFonts = (await Promise.all(${JSON.stringify(fontFamilies)}.map(async (family) => {
        const faces = await document.fonts.load('16px "' + family + '"', "Grida");
        return faces.some((face) => face.family === family && face.status === "loaded") ? null : family;
      }))).filter(Boolean);
      return {
        failures,
        missingFonts,
        bodyFont: getComputedStyle(document.body).fontFamily,
      };
    })()
  `);
    assert.deepEqual(
      result.failures,
      [],
      "Bundled images that failed to decode"
    );
    assert.deepEqual(
      result.missingFonts,
      [],
      "UI fonts must load from the bundle"
    );
    assert.match(result.bodyFont, /^"?Inter Variable"?[,\s]/);
    window.destroy();
    console.log("Bundled renderer assets verified");
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
