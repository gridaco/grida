// Opt-in. Uses real local sign-ins and may consume plan credits.
// Only synthetic markers, in a disposable empty project. No Electron windows.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { AcpResources } from "../src/main/acp-resources";
import { AcpWorkspace } from "../src/main/acp-workspace";
import { buildAcpAdapters } from "./build-acp-adapters.mjs";
import { verifyLocalAgents } from "./bundled-local-agents.mjs";

// The optional installed fixture is read-only. Only a disposable sibling
// of the project may be populated with a developer build.
async function adapters(temporary: string) {
  const app = process.env.GRIDA_DESKTOP_TEST_ACP_APP;
  if (app === undefined) {
    const bundle = join(temporary, "application");
    await buildAcpAdapters(join(bundle, "adapters"));
    return bundle;
  }
  if (!isAbsolute(app) || !app.endsWith(".app"))
    throw new Error("Expected an absolute path to a Grida app");
  const contents = AcpResources.directory(
    join(AcpResources.directory(app), "Contents")
  );
  const field = (key: string) =>
    execFileSync(
      "/usr/bin/plutil",
      ["-extract", key, "raw", "-o", "-", join(contents, "Info.plist")],
      { encoding: "utf8", env: {} }
    ).trim();
  const name = field("CFBundleExecutable");
  if (
    !["co.grida.desktop", "co.grida.insiders"].includes(
      field("CFBundleIdentifier")
    ) ||
    !["Grida", "Grida Insiders"].includes(name)
  )
    throw new Error("Expected a Grida application bundle");
  const execPath = join(AcpResources.directory(join(contents, "MacOS")), name);
  const stat = lstatSync(execPath);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.mode & 0o6022 ||
    (stat.uid !== process.getuid?.() && stat.uid !== 0)
  )
    throw new Error("Invalid application executable");
  accessSync(execPath, constants.X_OK);
  execFileSync("/usr/bin/lipo", [execPath, "-verify_arch", "arm64"], {
    env: {},
  });
  const resourcesPath = AcpResources.directory(join(contents, "Resources"));
  AcpResources.directory(join(resourcesPath, "adapters"));
  AcpResources.preload(resourcesPath);
  if (!verifyLocalAgents(resourcesPath, process.platform, process.arch))
    throw new Error("Expected the Apple silicon local agent resources");
  vi.stubGlobal(
    "process",
    Object.create(process, {
      execPath: { value: execPath },
      resourcesPath: { value: resourcesPath },
    })
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return resourcesPath;
}

async function idle(workspace: AcpWorkspace, count: number) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const view = workspace.view();
    if (
      view.error ||
      view.status === "uncertain" ||
      view.messages.at(-1)?.failure
    )
      throw new Error(view.error || "Could not confirm agent response");
    if (view.questions?.length || view.permissions.length)
      throw new Error(
        "Unexpected approval or question during a text-only turn"
      );
    if (
      view.status === "idle" &&
      !view.preparing &&
      view.messages.length === count
    )
      return view;
    await sleep(100);
  }
  throw new Error("Agent did not settle");
}

it
  .runIf(process.env.GRIDA_DESKTOP_TEST_ACP === "1")
  .each(["claude", "codex"] as const)(
  "%s edits in place across reopen and forks only on request",
  async (agent) => {
    const temporary = mkdtempSync(join(realpathSync(tmpdir()), "grida-acp-"));
    onTestFinished(() => rmSync(temporary, { recursive: true, force: true }));
    const root = join(temporary, "project");
    const file = join(temporary, "chats.json");
    const peer = (): string =>
      JSON.parse(readFileSync(file, "utf8")).chats[0].peer;
    mkdirSync(root);
    const bundle = await adapters(temporary);
    const open = () =>
      new AcpWorkspace({
        root,
        file,
        bundle,
        attached: () => true,
        grida: undefined,
        film: undefined,
        selection: undefined,
        browser: undefined,
        extensions: async () => undefined,
        followUp: () => "queue",
        check: async () => {},
        publish: () => {},
        onLifecycle: () => {},
      });
    let workspace = open();
    const current = () => workspace.view().chatId;
    async function prepare() {
      await workspace.dispatch({ type: "prepare", chatId: current() });
      return idle(workspace, workspace.view().messages.length);
    }
    async function send(text: string) {
      const count = workspace.view().messages.length + 2;
      const chatId = current();
      await workspace.dispatch({ type: "draft", chatId, text });
      await workspace.dispatch({ type: "send", chatId, text });
      return (await idle(workspace, count)).messages.at(-1)?.text;
    }
    const [first, old, later, edited] = Array.from({ length: 4 }, () =>
      randomUUID().slice(0, 8)
    );
    const remember = (token: string) =>
      "Remember this test token and reply with it exactly, no tools: " + token;
    async function checkContext() {
      const answer = await send(
        "List only all the test tokens in my messages, in order. No tools."
      );
      expect(answer).toContain(first);
      expect(answer).toContain(edited);
      expect(answer).not.toContain(old);
      expect(answer).not.toContain(later);
    }
    try {
      if (workspace.view().agent !== agent)
        await workspace.dispatch({ type: "select", agent });
      const ready = await prepare();
      expect(ready.agent).toBe(agent);
      expect(ready.models?.options.length).toBeGreaterThan(0);
      for (const token of [first, old, later])
        expect(await send(remember(token))).toContain(token);
      const chatId = current();
      const original = peer();
      expect(original).toBeTruthy();
      const messageId = workspace.view().messages[2].id;
      const draft = "Unsent draft";
      await workspace.dispatch({ type: "draft", chatId, text: draft });
      await workspace.close();
      workspace = open();
      expect((await prepare()).reviseBefore).toContain(messageId);
      await workspace.dispatch({
        type: "revise",
        chatId,
        messageId,
        text: remember(edited),
      });
      const revised = await idle(workspace, 4);
      expect(revised.messages[3].text).toContain(edited);
      expect(revised.chats).toHaveLength(1);
      expect(revised.chatId).toBe(chatId);
      expect(peer()).toBe(original);
      await workspace.close();
      workspace = open();
      workspace.present();
      const reopened = await prepare();
      expect(reopened.draft).toBe(draft);
      expect(reopened.reviseBefore).toContain(reopened.messages[2].id);
      expect(peer()).toBe(original);
      await checkContext();

      await workspace.dispatch({
        type: "fork",
        chatId,
        messageId: reopened.messages[3].id,
      });
      expect(current()).not.toBe(chatId);
      const branch = await idle(workspace, 4);
      expect(branch.parentChatId).toBe(chatId);
      expect(branch.reviseBefore).toContain(branch.messages[2].id);
      expect(peer()).not.toBe(original);
      await checkContext();
      await workspace.dispatch({ type: "open", id: chatId });
      expect(workspace.view().messages).toHaveLength(6);
      expect(peer()).toBe(original);
    } finally {
      await workspace.close();
    }
  },
  720000
);
