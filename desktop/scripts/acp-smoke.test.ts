// Opt-in. Uses real local sign-ins and may consume plan credits.
// Only synthetic markers, in a disposable empty project. No Electron windows.
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { AcpWorkspace } from "../src/main/acp-workspace";
import { buildAcpAdapters } from "./build-acp-adapters.mjs";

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
    const bundle = mkdtempSync(join(realpathSync(tmpdir()), "grida-acp-"));
    const root = join(bundle, "project");
    const file = join(bundle, "chats.json");
    const peer = (): string =>
      JSON.parse(readFileSync(file, "utf8")).chats[0].peer;
    onTestFinished(() => rmSync(bundle, { recursive: true, force: true }));
    mkdirSync(root);
    await buildAcpAdapters(join(bundle, "adapters"));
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
