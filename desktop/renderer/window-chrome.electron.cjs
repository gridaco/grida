const { writeFile } = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow } = require("electron");
require("../scripts/hidden-electron.cjs")(app);

const profile = process.argv[2];
app.setPath("userData", profile);

app
  .whenReady()
  .then(async () => {
    const stylesheet = pathToFileURL(
      path.resolve(__dirname, "../../editor/app/editor.css")
    ).href;
    const page = path.join(profile, "index.html");
    await writeFile(
      page,
      `<!doctype html>
      <link rel="stylesheet" href="${stylesheet}">
      <style>
        body { margin: 0; }
        header { display: flex; }
        .desktop-native-drag-scroll-viewport { width: 64px; overflow-x: auto; white-space: nowrap; }
        main { height: 180px; overflow-y: auto; }
        main > div { padding: 24px 0 400px; }
        #splitter { position: absolute; top: 0; right: 64px; height: 200px; width: 8px; }
        #dialog { position: fixed; top: 16px; left: 40%; width: 140px; }
      </style>
      <header id="title-bar" class="desktop-drag-area desktop-title-bar-height">
        <button id="history">Back</button>
        <div id="tab-exclusion" class="desktop-no-drag">Visible tab area</div>
        <div class="desktop-native-drag-scroll-viewport">
          <button id="moving-tab" class="desktop-no-drag">A wide editor tab</button>
          <button id="moving-close">Close</button>
        </div>
      </header>
      <div id="splitter" class="desktop-no-drag-overlay"></div>
      <main>
        <div>
          <a id="gallery-link" href="#preview">Reference</a>
          <button id="preview">Preview</button>
          <input id="caption" aria-label="Caption">
          <textarea id="prompt" aria-label="Prompt"></textarea>
          <select id="style" aria-label="Style"><option>Default</option></select>
          <div id="content-controls" class="desktop-no-drag">Content controls</div>
        </div>
      </main>
      <div id="dialog" data-slot="dialog-content" role="dialog" aria-label="Gallery settings">
        <button id="dialog-close">Close</button>
      </div>`
    );
    const win = new BrowserWindow({ show: false, titleBarStyle: "hidden" });
    await win.loadFile(page);

    const result = await win.webContents.executeJavaScript(`(() => {
      const scroller = document.querySelector("main");
      const preview = document.getElementById("preview");
      const titleBar = document.getElementById("title-bar").getBoundingClientRect();
      scroller.scrollTop = Math.round(preview.getBoundingClientRect().top - 8);
      const bounds = preview.getBoundingClientRect();
      return {
        clippedPreviewOverlapsTitleBar: bounds.bottom > titleBar.top && bounds.bottom <= titleBar.bottom,
        regions: Object.fromEntries(Array.from(document.querySelectorAll("[id]"), (element) => [
          element.id,
          getComputedStyle(element).getPropertyValue("-webkit-app-region"),
        ])),
      };
    })()`);

    process.stdout.write(JSON.stringify(result), () => app.exit(0));
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
