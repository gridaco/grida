// GRIDA-SEC-004 / GRIDA-SEC-005 — evaluated only by Main in isolated worlds
// on the fixed hosted and bundled migration documents.
globalThis.gridaRendererDraftMigration = ({ source, chunkSize }) => {
  const databaseName = "grida-composer-drafts";
  const storeName = "attachments";
  const completionKey = "grida.desktop.hosted-renderer-migration.v1";
  const draftPrefixes = [
    "grida.composer-draft.v1:",
    "grida.composer-draft-modes.v1:",
    "grida.composer-draft-context.v1:",
    "grida.composer-pending.v1:",
    "grida.composer-missing-attachment.v1:",
    "grida.composer-outgoing-rotation.v1:",
    "grida.workspaceViewState:",
  ];
  const navigationKeys = new Set([
    "grida.lastWorkspace",
    "grida.desktop.browser.openWebIn",
    "grida.desktop.browser.openLocalIn",
  ]);
  const chatSelectionKey = /^grida\.nativeChat\.[a-f0-9]{16}$/;
  const themes = new Set(["system", "light", "dark"]);
  let database;
  let readable = [];
  let writing;

  class UnsupportedDraftValue extends Error {}

  function allowedKey(key) {
    return (
      key === "theme" ||
      navigationKeys.has(key) ||
      chatSelectionKey.test(key) ||
      draftPrefixes.some((prefix) => key.startsWith(prefix))
    );
  }

  function chatSelection(value) {
    let selection;
    try {
      selection = JSON.parse(value);
    } catch {
      return null;
    }
    if (!Array.isArray(selection?.sessions)) return null;
    // Match the hosted NativeChatController selection format. The draft ID
    // identifies the blank chat's composer state, even before a chat exists.
    const sessions = selection.sessions
      .filter(
        (id) => typeof id === "string" && /^[A-Za-z0-9_.:@/-]{1,256}$/.test(id)
      )
      .slice(0, 12);
    return JSON.stringify({
      selected: sessions.includes(selection.selected)
        ? selection.selected
        : null,
      sessions,
      ...(typeof selection.draftId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
          selection.draftId
        ) && {
          draftId: selection.draftId,
        }),
      ...(typeof selection.profileId === "string" &&
        /^[a-f0-9]{64}$/.test(selection.profileId) && {
          profileId: selection.profileId,
        }),
    });
  }

  async function openDatabase() {
    if (source) {
      const existing = (await indexedDB.databases()).find(
        ({ name }) => name === databaseName
      );
      if (!existing) return null;
      if (existing.version !== 1)
        throw new Error("Unknown draft database version");
    }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        if (source) request.transaction.abort();
        else request.result.createObjectStore(storeName);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () =>
        reject(new Error("Draft database unavailable"));
    });
  }

  async function readStore(operation) {
    database ??= openDatabase();
    const db = await database;
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, "readonly");
      const request = operation(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(new Error("Draft read failed"));
    });
  }

  function encode(value, ancestors) {
    if (value === undefined) return ["undefined"];
    if (typeof value === "bigint") return ["bigint", value.toString()];
    if (
      typeof value === "number" &&
      (!Number.isFinite(value) || Object.is(value, -0))
    ) {
      return ["number", Object.is(value, -0) ? "-0" : String(value)];
    }
    if (value === null || typeof value !== "object") return value;
    if (value instanceof File || value instanceof ArrayBuffer) {
      const index = readable.length;
      readable.push(value);
      return ["binary", index];
    }
    if (ancestors.has(value)) throw new UnsupportedDraftValue();
    ancestors.add(value);
    try {
      if (Array.isArray(value))
        return ["array", value.map((entry) => encode(entry, ancestors))];
      if (Object.getPrototypeOf(value) !== Object.prototype)
        throw new UnsupportedDraftValue();
      return [
        "object",
        Object.entries(value).map(([key, entry]) => [
          key,
          encode(entry, ancestors),
        ]),
      ];
    } finally {
      ancestors.delete(value);
    }
  }

  function decode(value, binaries) {
    if (!Array.isArray(value)) return value;
    switch (value[0]) {
      case "undefined":
        return undefined;
      case "bigint":
        return BigInt(value[1]);
      case "number":
        return Number(value[1]);
      case "binary":
        return binaries[value[1]];
      case "array":
        return value[1].map((entry) => decode(entry, binaries));
      case "object":
        return Object.fromEntries(
          value[1].map(([key, entry]) => [key, decode(entry, binaries)])
        );
      default:
        throw new Error("Unsupported draft migration encoding");
    }
  }

  const reader = {
    async inventory() {
      const local = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key !== null && allowedKey(key)) local.push(key);
      }
      const keys = (await readStore((store) => store.getAllKeys())) ?? [];
      return { local, rows: keys.filter((key) => typeof key === "string") };
    },
    readLocal(key) {
      if (!allowedKey(key)) throw new Error("Unknown draft storage key");
      const value = localStorage.getItem(key);
      return chatSelectionKey.test(key) ? chatSelection(value) : value;
    },
    async readRow(key) {
      readable = [];
      const values = await readStore((store) => store.getAll(key, 1));
      if (!values?.length)
        throw new Error("A hosted draft disappeared during migration");
      let tree;
      try {
        tree = encode(values[0], new WeakSet());
      } catch (error) {
        if (!(error instanceof UnsupportedDraftValue)) throw error;
        readable = [];
        return null;
      }
      return {
        tree,
        binaries: readable.map((item) =>
          item instanceof File
            ? {
                size: item.size,
                file: {
                  name: item.name,
                  type: item.type,
                  lastModified: item.lastModified,
                },
              }
            : { size: item.byteLength }
        ),
      };
    },
    async readChunk(index, offset) {
      const value = readable[index];
      const bytes = new Uint8Array(
        value instanceof File
          ? await value.slice(offset, offset + chunkSize).arrayBuffer()
          : value.slice(offset, offset + chunkSize)
      );
      let text = "";
      for (let i = 0; i < bytes.length; i += 8192)
        text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(text);
    },
  };

  const writer = {
    complete() {
      return localStorage.getItem(completionKey) === "1";
    },
    async hasRow(key) {
      return (await readStore((store) => store.getKey(key))) !== undefined;
    },
    beginRow(descriptor) {
      writing = {
        tree: descriptor.tree,
        binaries: descriptor.binaries.map(({ size, file }) => ({
          bytes: new Uint8Array(size),
          file,
          offset: 0,
        })),
      };
    },
    appendChunk(index, data) {
      const binary = writing.binaries[index];
      const bytes = atob(data);
      const expected = Math.min(chunkSize, binary.bytes.length - binary.offset);
      if (!expected || expected !== bytes.length)
        throw new Error("Incomplete draft bytes");
      for (let i = 0; i < bytes.length; i++)
        binary.bytes[binary.offset + i] = bytes.charCodeAt(i);
      binary.offset += bytes.length;
    },
    async commitRow(key) {
      const { tree, binaries } = writing;
      writing = undefined;
      const value = decode(
        tree,
        binaries.map(({ bytes, file, offset }) => {
          if (offset !== bytes.length)
            throw new Error("Incomplete draft bytes");
          return file ? new File([bytes], file.name, file) : bytes.buffer;
        })
      );
      database ??= openDatabase();
      const db = await database;
      await new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, "readwrite", {
          durability: "strict",
        });
        const store = transaction.objectStore(storeName);
        const existing = store.getKey(key);
        existing.onsuccess = () => {
          if (existing.result === undefined) store.add(value, key);
        };
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(new Error("Draft write failed"));
      });
    },
    writeLocal(key, value) {
      if (!allowedKey(key)) throw new Error("Unknown draft storage key");
      if (key === "theme" && !themes.has(value)) return;
      if (value !== null && localStorage.getItem(key) === null)
        localStorage.setItem(key, value);
    },
    finish() {
      localStorage.setItem(completionKey, "1");
    },
  };

  globalThis.gridaRendererDraftMigration = source ? reader : writer;
  return true;
};
