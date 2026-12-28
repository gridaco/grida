// GRIDA-SEC-004 / GRIDA-SEC-005 — isolated renderer storage migration fixture.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { writeFile } = require("node:fs/promises");
const { app, BrowserWindow, protocol } = require("electron");
require("../../scripts/hidden-electron.cjs")(app);

const [
  migrationModule,
  rendererModule,
  hostedRouteModule,
  resultPath,
  profile,
  scenario,
] = process.argv.slice(2);
const { migrateHostedRendererDrafts } = require(migrationModule);
const { GET: hostedMigrationDocument } = require(hostedRouteModule);
const {
  BUNDLED_RENDERER_BASE_URL,
  BUNDLED_RENDERER_SCHEME,
  bundledRendererSession,
  installBundledRenderer,
} = require(rendererModule);

app.setPath("userData", profile);
app.setPath("sessionData", profile);
protocol.registerSchemesAsPrivileged([BUNDLED_RENDERER_SCHEME]);
app.on("window-all-closed", () => {});

const suppliedDocument = "/desktop/auth/migrate-onboarding";
const bundledDocument = `${BUNDLED_RENDERER_BASE_URL}/renderer-migration`;
const workspaceId = "ba78b16aaeb120c8";
const legacySelection = {
  selected: null,
  sessions: ["previous-chat"],
  draftId: "f94d5741-de78-4fc9-a1fd-320c879cecdd",
  profileId: "a".repeat(64),
};
const textKey = `grida.composer-draft.v1:${workspaceId}:draft/${legacySelection.draftId}`;
let sourceLoads = 0;
let sourceUnavailable = false;
const server = createServer(async (request, response) => {
  if (request.url !== suppliedDocument) {
    response.writeHead(404).end();
    return;
  }
  sourceLoads++;
  if (sourceUnavailable) {
    request.socket.destroy();
    return;
  }
  const document = hostedMigrationDocument();
  response.writeHead(document.status, {
    ...Object.fromEntries(document.headers),
    "set-cookie":
      "fixture-session=old-origin-only; HttpOnly; SameSite=Lax; Path=/",
  });
  response.end(await document.text());
});

function withStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("grida-composer-drafts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("attachments");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction("attachments", mode);
      const request = run(transaction.objectStore("attachments"));
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

function inWindow(window, fn, ...args) {
  return window.webContents.executeJavaScriptInIsolatedWorld(1002, [
    {
      code: `(${fn.toString()})((${withStore.toString()}), ...${JSON.stringify(args)})`,
    },
  ]);
}

async function readState(withStore, key) {
  const row = await withStore("readonly", (store) => store.get("first"));
  const pending = await withStore("readonly", (store) =>
    store.get("\0pending:second")
  );
  const file = row?.entries[0].input.file;
  const bytes = file && new Uint8Array(await file.arrayBuffer());
  const raw = row?.entries[1].input.bytes;
  const draft = JSON.parse(localStorage.getItem(key));
  return {
    text: draft?.doc.content[0].content[0].text ?? null,
    theme: localStorage.getItem("theme"),
    workspace: localStorage.getItem("grida.lastWorkspace"),
    unrelated: localStorage.getItem("unrelated"),
    byteLength: bytes?.length,
    checksum:
      bytes &&
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))),
    first: bytes?.[0],
    last: bytes?.at(-1),
    file: file instanceof File && [file.name, file.type, file.lastModified],
    raw: raw instanceof ArrayBuffer && Array.from(new Uint8Array(raw)),
    inputId: pending?.submission.inputId,
  };
}

function readRememberedDraft(_withStore, workspace) {
  const selection = JSON.parse(
    localStorage.getItem(`grida.nativeChat.${workspace}`)
  );
  const draft = JSON.parse(
    localStorage.getItem(
      `grida.composer-draft.v1:${workspace}:draft/${selection?.draftId}`
    )
  );
  return { selection, text: draft?.doc.content[0].content[0].text ?? null };
}

function draftText(text) {
  return JSON.stringify({
    doc: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
    at: 1701,
    revision: "00000000-0000-4000-8000-000000000001",
  });
}

async function run() {
  await app.whenReady();
  installBundledRenderer(profile);
  if (scenario === "relaunch") {
    // This origin deliberately has no hosted migration document. The bundled
    // profile must stand on its own after a clean migration and restart.
    await migrateHostedRendererDrafts("http://127.0.0.1:1");
    const restored = new BrowserWindow({
      show: false,
      webPreferences: { session: bundledRendererSession() },
    });
    await restored.loadURL(bundledDocument);
    const state = await inWindow(restored, readState, textKey);
    assert.equal(state.text, "new work");
    assert.equal(state.byteLength, 262145);
    assert.deepEqual(state.file, ["example.png", "image/png", 1701]);
    assert.equal(state.inputId, "same-request");
    assert.deepEqual(
      await inWindow(restored, readRememberedDraft, workspaceId),
      {
        selection: legacySelection,
        text: "new work",
      }
    );
    restored.destroy();
    await writeFile(resultPath, "relaunch passed\n");
    return;
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const source = new BrowserWindow({ show: false });
  const target = new BrowserWindow({
    show: false,
    webPreferences: { session: bundledRendererSession() },
  });
  await source.loadURL(base + suppliedDocument);
  await target.loadURL(bundledDocument);
  const hostedResponse = hostedMigrationDocument();
  assert.equal(hostedResponse.headers.get("cache-control"), "no-store");
  assert.match(
    hostedResponse.headers.get("content-security-policy"),
    /default-src 'none'/
  );
  assert.equal(
    await source.webContents.executeJavaScript("document.scripts.length"),
    0
  );
  assert.equal(
    await source.webContents.executeJavaScript(
      "document.body.childElementCount"
    ),
    0
  );
  await inWindow(
    source,
    async (withStore, key, draft, workspace, selection) => {
      localStorage.setItem(key, draft);
      localStorage.setItem(
        `grida.nativeChat.${workspace}`,
        JSON.stringify({
          ...selection,
          sessions: [...selection.sessions, "invalid session"],
          unrelatedField: "do not move",
        })
      );
      localStorage.setItem("grida.nativeChat.other", JSON.stringify(selection));
      localStorage.setItem(
        "grida.lastWorkspace",
        '{"version":2,"surface":"home"}'
      );
      localStorage.setItem("theme", "dark");
      localStorage.setItem("grida.desktop.onboarding.completed.v1", "1");
      localStorage.setItem("unrelated", "do not move");
      const bytes = new Uint8Array(262145);
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
      bytes[0] = 10;
      bytes[bytes.length - 1] = 30;
      await withStore("readwrite", (store) => {
        store.put(
          {
            kind: "batch",
            entries: [
              {
                id: "image",
                card: { name: "example.png" },
                input: {
                  kind: "image",
                  file: new File([bytes], "example.png", {
                    type: "image/png",
                    lastModified: 1701,
                  }),
                },
              },
              {
                id: "raw",
                card: { name: "data.bin" },
                input: {
                  kind: "file",
                  name: "data.bin",
                  bytes: Uint8Array.from([70, 60, 50]).buffer,
                },
              },
            ],
            draftRevision: "00000000-0000-4000-8000-000000000001",
          },
          "first"
        );
        store.put(
          {
            kind: "pending",
            version: 1,
            key: "second",
            submission: {
              inputId: "same-request",
              text: "existing request",
              mode: "enqueue",
              allowLibrarySelection: false,
            },
          },
          "\0pending:second"
        );
        const cyclic = {};
        cyclic.self = cyclic;
        store.put(cyclic, "z-cyclic-value");
        store.put({ kind: "missing", name: "unreachable" }, 42);
        return store.put(new Date(1000), "z-invalid-value");
      });
    },
    textKey,
    draftText("draft from the old renderer"),
    workspaceId,
    legacySelection
  );
  assert.equal(
    await source.webContents.executeJavaScript(
      'localStorage.getItem("grida.desktop.onboarding.completed.v1")'
    ),
    "1"
  );

  sourceUnavailable = true;
  await assert.rejects(
    migrateHostedRendererDrafts(base),
    /migrate saved Desktop work/
  );
  assert.equal((await inWindow(target, readState, textKey)).text, null);
  sourceUnavailable = false;

  await migrateHostedRendererDrafts(base);
  async function readSkippedRows(withStore) {
    const date = await withStore("readonly", (store) =>
      store.get("z-invalid-value")
    );
    const cyclic = await withStore("readonly", (store) =>
      store.get("z-cyclic-value")
    );
    const numericKey = await withStore("readonly", (store) => store.get(42));
    return [
      date?.valueOf() ?? null,
      !!cyclic && cyclic.self === cyclic,
      !!numericKey,
    ];
  }
  assert.deepEqual(await inWindow(source, readSkippedRows), [1000, true, true]);
  assert.deepEqual(await inWindow(target, readSkippedRows), [
    null,
    false,
    false,
  ]);
  const hosted = await inWindow(source, readState, textKey);
  const bundled = await inWindow(target, readState, textKey);
  assert.deepEqual(bundled, { ...hosted, unrelated: null });
  assert.equal(hosted.text, "draft from the old renderer");
  assert.equal(hosted.unrelated, "do not move");
  assert.equal(hosted.theme, "dark");
  assert.equal(hosted.workspace, '{"version":2,"surface":"home"}');
  assert.deepEqual(hosted.file, ["example.png", "image/png", 1701]);
  assert.equal(hosted.byteLength, 262145);
  assert.equal(hosted.first, 10);
  assert.equal(hosted.last, 30);
  assert.deepEqual(hosted.raw, [70, 60, 50]);
  assert.equal(hosted.inputId, "same-request");
  assert.deepEqual(await inWindow(target, readRememberedDraft, workspaceId), {
    selection: legacySelection,
    text: "draft from the old renderer",
  });
  assert.equal(
    await inWindow(target, () =>
      localStorage.getItem("grida.nativeChat.other")
    ),
    null
  );
  assert.equal(await inWindow(target, () => document.cookie), "");
  assert.equal(
    (await source.webContents.session.cookies.get({ url: base })).length,
    1
  );

  const loads = sourceLoads;
  await inWindow(
    target,
    (_withStore, key, draft) => {
      localStorage.setItem(key, draft);
    },
    textKey,
    draftText("new work")
  );
  await migrateHostedRendererDrafts(base);
  assert.equal(sourceLoads, loads);
  assert.equal((await inWindow(target, readState, textKey)).text, "new work");
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  bundledRendererSession().flushStorageData();
  source.destroy();
  target.destroy();
  await writeFile(resultPath, "ok\n");
}

run().then(
  () => app.quit(),
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
